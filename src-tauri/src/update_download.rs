//! In-app update: download this platform's installer from a release in the
//! public downloads repo, check it against that release's `SHA256SUMS`, save it
//! to Downloads and open it. The user clicks through the installer; nothing is
//! installed silently. Only on the user's click, for a version newer than this
//! build. Package-manager installs (Homebrew, .deb/.rpm) keep their own command.
//!
//! Plain HTTPS GETs with verified TLS and `User-Agent: Vaaradhi`, redirects only
//! to GitHub's release hosts, a size cap and timeouts. Sends nothing about the user.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::error::{AppError, AppResult};
use crate::update::{CURRENT, Version};

const REPO: &str = "iamgpavan/vaaradhi-releases";
/// Hosts a download may be served from (GitHub redirects release assets to its CDN).
const HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const MAX_REDIRECTS: usize = 4;
const MAX_HEAD: usize = 16 << 10;
const MAX_SUMS: u64 = 64 << 10;
const MAX_INSTALLER: u64 = 400 << 20;
/// Per connect / read: a stalled download fails instead of hanging.
const STALL: Duration = Duration::from_secs(30);
const PROGRESS_EVERY: Duration = Duration::from_millis(200);

/// The release asset for this platform, by file name suffix.
#[cfg(target_os = "macos")]
const SUFFIX: Option<&str> = Some("_universal.dmg");
#[cfg(all(windows, target_arch = "x86_64"))]
const SUFFIX: Option<&str> = Some("_x64-setup.exe");
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const SUFFIX: Option<&str> = Some("_amd64.AppImage");
#[cfg(not(any(
    target_os = "macos",
    all(windows, target_arch = "x86_64"),
    all(target_os = "linux", target_arch = "x86_64")
)))]
const SUFFIX: Option<&str> = None;

/// One download at a time.
static BUSY: AtomicBool = AtomicBool::new(false);

/// Holds [`BUSY`]; released on drop, on every return path (and if the task is dropped).
struct Busy;

impl Busy {
    fn take() -> AppResult<Self> {
        if BUSY.swap(true, Ordering::SeqCst) {
            Err(AppError::Invalid("an update is already downloading"))
        } else {
            Ok(Busy)
        }
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub bytes: u64,
    pub total: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Downloaded {
    pub path: String,
    /// The installer was opened (macOS, Windows); on Linux the folder was.
    pub opened: bool,
}

/// Whether this copy can update itself by download: not when a package manager
/// installed it (it would fight the package manager), and only where a release
/// asset exists for this platform.
pub fn can_download() -> bool {
    SUFFIX.is_some() && !managed()
}

#[cfg(target_os = "macos")]
fn managed() -> bool {
    [
        "/opt/homebrew/Caskroom/vaaradhi",
        "/usr/local/Caskroom/vaaradhi",
    ]
    .iter()
    .any(|p| Path::new(p).exists())
}
#[cfg(target_os = "linux")]
fn managed() -> bool {
    // Only an AppImage can be replaced by a download; .deb/.rpm/Homebrew can't.
    std::env::var_os("APPIMAGE").is_none()
}
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn managed() -> bool {
    false
}

/// An `https://` URL on one of [`HOSTS`]: `(host, path-and-query)`.
fn parse_url(url: &str) -> Option<(&'static str, &str)> {
    let rest = url.strip_prefix("https://")?;
    let slash = rest.find('/')?;
    let (host, path) = rest.split_at(slash);
    if path.bytes().any(|b| b <= b' ' || b == 0x7f) {
        return None;
    }
    // Exact match: no port, no user info, no look-alike suffixes.
    HOSTS.iter().find(|h| **h == host).map(|h| (*h, path))
}

#[derive(Debug, PartialEq, Eq)]
struct Head {
    status: u16,
    length: Option<u64>,
    chunked: bool,
    location: Option<String>,
}

/// Read a response head; returns it and any body bytes read past it.
async fn read_head<R: AsyncRead + Unpin>(r: &mut R) -> AppResult<(Head, Vec<u8>)> {
    let bad = || AppError::Connection("unexpected reply from GitHub".into());
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let end = loop {
        if let Some(i) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if raw.len() > MAX_HEAD {
            return Err(bad());
        }
        let n = read(r, &mut buf).await?;
        if n == 0 {
            return Err(bad());
        }
        raw.extend_from_slice(&buf[..n]);
    };
    let text = std::str::from_utf8(&raw[..end]).map_err(|_| bad())?;
    let mut lines = text.split("\r\n");
    let status = lines
        .next()
        .and_then(|l| l.split(' ').nth(1))
        .and_then(|s| s.parse().ok())
        .ok_or_else(bad)?;
    let mut head = Head {
        status,
        length: None,
        chunked: false,
        location: None,
    };
    for l in lines {
        let Some((k, v)) = l.split_once(':') else {
            continue;
        };
        let v = v.trim();
        match k.trim().to_ascii_lowercase().as_str() {
            "content-length" => head.length = Some(v.parse().map_err(|_| bad())?),
            "transfer-encoding" => head.chunked = v.to_ascii_lowercase().contains("chunked"),
            "location" => head.location = Some(v.to_owned()),
            _ => {}
        }
    }
    Ok((head, raw[end + 4..].to_vec()))
}

async fn read<R: AsyncRead + Unpin>(r: &mut R, buf: &mut [u8]) -> AppResult<usize> {
    match tokio::time::timeout(STALL, r.read(buf)).await {
        Err(_) => Err(AppError::Connection("the download stalled".into())),
        Ok(Ok(n)) => Ok(n),
        // Some servers close without TLS close_notify after `Connection: close`.
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(0),
        Ok(Err(e)) => Err(AppError::Connection(format!("download failed: {e}"))),
    }
}

/// Copy a `Content-Length` body into `out`, hashing it; at most `max` bytes.
async fn copy_body<R: AsyncRead + Unpin>(
    r: &mut R,
    head: &Head,
    first: Vec<u8>,
    max: u64,
    out: &mut (dyn Write + Send),
    progress: &mut (dyn FnMut(DownloadProgress) + Send),
) -> AppResult<[u8; 32]> {
    // GitHub's asset hosts send a length; anything else is not what we expect.
    let total = match (head.chunked, head.length) {
        (false, Some(n)) => n,
        _ => return Err(AppError::Connection("unexpected reply from GitHub".into())),
    };
    if total > max {
        return Err(AppError::Invalid("the download is larger than expected"));
    }
    let mut hash = Sha256::new();
    let mut got = 0u64;
    let mut last = std::time::Instant::now();
    let mut chunk = first;
    let mut buf = vec![0u8; 64 << 10];
    loop {
        let take = chunk.len().min((total - got) as usize);
        hash.update(&chunk[..take]);
        out.write_all(&chunk[..take])?;
        got += take as u64;
        if got == total {
            break;
        }
        if last.elapsed() >= PROGRESS_EVERY {
            last = std::time::Instant::now();
            progress(DownloadProgress { bytes: got, total });
        }
        let n = read(r, &mut buf).await?;
        if n == 0 {
            return Err(AppError::Connection("the download ended early".into()));
        }
        chunk = buf[..n].to_vec();
    }
    progress(DownloadProgress { bytes: got, total });
    Ok(hash.finalize().into())
}

/// GET `url`, following redirects within [`HOSTS`], and copy the body into `out`.
async fn get(
    url: &str,
    max: u64,
    out: &mut (dyn Write + Send),
    progress: &mut (dyn FnMut(DownloadProgress) + Send),
) -> AppResult<[u8; 32]> {
    let mut url = url.to_owned();
    for _ in 0..=MAX_REDIRECTS {
        let (host, path) =
            parse_url(&url).ok_or(AppError::Invalid("download link is not a GitHub release"))?;
        let tcp = tokio::time::timeout(STALL, tokio::net::TcpStream::connect((host, 443)))
            .await
            .map_err(|_| AppError::Connection("GitHub did not answer in time".into()))?
            .map_err(|e| AppError::Connection(format!("could not reach GitHub: {e}")))?;
        let connector =
            tokio_rustls::TlsConnector::from(std::sync::Arc::new(crate::tls::verified()));
        let name = rustls::pki_types::ServerName::try_from(host).expect("valid host");
        let mut tls = tokio::time::timeout(STALL, connector.connect(name, tcp))
            .await
            .map_err(|_| AppError::Connection("GitHub did not answer in time".into()))?
            .map_err(|e| AppError::Connection(format!("could not reach GitHub: {e}")))?;
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: Vaaradhi\r\nAccept: application/octet-stream\r\nConnection: close\r\n\r\n"
        );
        tls.write_all(req.as_bytes())
            .await
            .map_err(|e| AppError::Connection(format!("could not reach GitHub: {e}")))?;
        let (head, first) = read_head(&mut tls).await?;
        match head.status {
            200 => return copy_body(&mut tls, &head, first, max, out, progress).await,
            301 | 302 | 303 | 307 | 308 => {
                url = head
                    .location
                    .ok_or_else(|| AppError::Connection("unexpected reply from GitHub".into()))?;
            }
            404 => {
                return Err(AppError::Connection(
                    "that release has no download for this platform".into(),
                ));
            }
            s => return Err(AppError::Connection(format!("GitHub replied {s}"))),
        }
    }
    Err(AppError::Connection("too many redirects".into()))
}

/// The installer named in `SHA256SUMS` for `suffix`, with its expected hash.
fn pick_asset(sums: &str, suffix: &str) -> Option<(String, [u8; 32])> {
    sums.lines().find_map(|l| {
        let (hex, name) = l.split_once(char::is_whitespace)?;
        let name = name.trim_start().trim_start_matches('*');
        let ok = name.starts_with("Vaaradhi")
            && name.ends_with(suffix)
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-+".contains(c));
        if !ok || hex.len() != 64 {
            return None;
        }
        let mut want = [0u8; 32];
        for (i, b) in want.iter_mut().enumerate() {
            *b = u8::from_str_radix(hex.get(i * 2..i * 2 + 2)?, 16).ok()?;
        }
        Some((name.to_owned(), want))
    })
}

/// A version this build may update to: well formed and newer.
fn check_version(version: &str) -> AppResult<()> {
    let ok = version.len() <= 64
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
        && matches!(
            (Version::parse(version), Version::parse(CURRENT)),
            (Some(v), Some(cur)) if v > cur
        );
    if ok {
        Ok(())
    } else {
        Err(AppError::Invalid("not a newer Vaaradhi version"))
    }
}

/// Download and verify the installer for `version` into `dir`.
pub async fn fetch_installer(
    version: &str,
    dir: &Path,
    progress: &mut (dyn FnMut(DownloadProgress) + Send),
) -> AppResult<PathBuf> {
    let suffix = SUFFIX.ok_or(AppError::Invalid("no download for this platform"))?;
    let base = format!("https://github.com/{REPO}/releases/download/v{version}");
    let mut sums = Vec::new();
    get(
        &format!("{base}/SHA256SUMS"),
        MAX_SUMS,
        &mut sums,
        &mut |_| {},
    )
    .await?;
    let sums = String::from_utf8(sums)
        .map_err(|_| AppError::Connection("unexpected SHA256SUMS".into()))?;
    let (name, want) = pick_asset(&sums, suffix).ok_or(AppError::Connection(
        "that release has no download for this platform".into(),
    ))?;
    // `pick_asset` allows only plain names (letters, digits, `._-+`).
    let (stem, ext) = name.rsplit_once('.').unwrap_or((&name, ""));
    let (file, path) = crate::export::create_unique(dir, stem, ext)?;
    let mut out = std::io::BufWriter::new(file);
    let res = get(&format!("{base}/{name}"), MAX_INSTALLER, &mut out, progress)
        .await
        .and_then(|got| {
            out.flush()?;
            if got == want {
                Ok(())
            } else {
                Err(AppError::Connection(
                    "the download does not match the release checksum; it was deleted".into(),
                ))
            }
        });
    drop(out);
    match res {
        Ok(()) => Ok(path),
        Err(e) => {
            let _ = std::fs::remove_file(&path);
            Err(e)
        }
    }
}

/// Download, verify and open the installer for `version`.
pub async fn download(
    version: &str,
    mut progress: impl FnMut(DownloadProgress) + Send,
) -> AppResult<Downloaded> {
    check_version(version)?;
    if !can_download() {
        return Err(AppError::Invalid(
            "update this copy with its package manager",
        ));
    }
    let _busy = Busy::take()?;
    let path = fetch_installer(version, &crate::export::downloads_dir()?, &mut progress).await?;
    let opened = open(&path).is_ok();
    Ok(Downloaded {
        path: path.display().to_string(),
        opened,
    })
}

/// Open the installer (the AppImage's folder on Linux, after making it executable).
fn open(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("/usr/bin/open");
        c.arg(path);
        c
    };
    #[cfg(windows)]
    let mut cmd = std::process::Command::new(path);
    #[cfg(not(any(target_os = "macos", windows)))]
    let mut cmd = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
        let mut c = std::process::Command::new("xdg-open");
        c.arg(path.parent().unwrap_or(path));
        c
    };
    cmd.spawn().map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_github_release_hosts_over_https() {
        assert_eq!(
            parse_url("https://github.com/a/b/releases/download/v1/x.dmg"),
            Some(("github.com", "/a/b/releases/download/v1/x.dmg"))
        );
        assert_eq!(
            parse_url("https://release-assets.githubusercontent.com/p/1?sig=a&x=1"),
            Some(("release-assets.githubusercontent.com", "/p/1?sig=a&x=1"))
        );
        for bad in [
            "http://github.com/a",
            "https://github.com.evil.io/a",
            "https://evil.io/github.com/a",
            "https://user@github.com/a",
            "https://github.com:8443/a",
            "https://github.com",
            "https://github.com/a\r\nHost: x",
            "https://github.com/a b",
        ] {
            assert_eq!(parse_url(bad), None, "{bad}");
        }
    }

    const SUMS: &str = "\
0000000000000000000000000000000000000000000000000000000000000001  Vaaradhi_0.2.0_universal.app.tar.gz
00000000000000000000000000000000000000000000000000000000000000ab  Vaaradhi_0.2.0_universal.dmg
00000000000000000000000000000000000000000000000000000000000000cd *Vaaradhi_0.2.0_x64-setup.exe
zz  Vaaradhi_0.2.0_amd64.AppImage
00000000000000000000000000000000000000000000000000000000000000ef  ../Vaaradhi_0.2.0_amd64.AppImage
";

    #[test]
    fn picks_this_platforms_asset_from_sha256sums() {
        let (name, hash) = pick_asset(SUMS, "_universal.dmg").unwrap();
        assert_eq!(name, "Vaaradhi_0.2.0_universal.dmg");
        assert_eq!(hash[31], 0xab);
        assert_eq!(pick_asset(SUMS, "_x64-setup.exe").unwrap().1[31], 0xcd);
        // A bad hash or a path in the name is never picked.
        assert_eq!(pick_asset(SUMS, "_amd64.AppImage"), None);
    }

    #[test]
    fn busy_is_released_on_every_path() {
        let held = Busy::take().unwrap();
        assert!(Busy::take().is_err());
        drop(held);
        // An early return (`?`) drops the guard too.
        let fail = || -> AppResult<()> {
            let _b = Busy::take()?;
            Err(AppError::Invalid("no Downloads folder"))
        };
        assert!(fail().is_err());
        assert!(Busy::take().is_ok());
    }

    #[test]
    fn only_newer_well_formed_versions() {
        assert!(check_version("999.0.0").is_ok());
        assert!(check_version(CURRENT).is_err());
        assert!(check_version("0.0.1").is_err());
        assert!(check_version("999.0.0/../x").is_err());
        assert!(check_version("").is_err());
    }

    async fn body(raw: &[u8], max: u64) -> AppResult<(Vec<u8>, [u8; 32], Vec<DownloadProgress>)> {
        let mut r = raw;
        let (head, first) = read_head(&mut r).await?;
        let mut out = Vec::new();
        let mut seen = Vec::new();
        let hash = copy_body(&mut r, &head, first, max, &mut out, &mut |p| seen.push(p)).await?;
        Ok((out, hash, seen))
    }

    #[tokio::test]
    async fn reads_heads_and_redirects() {
        let mut r: &[u8] = b"HTTP/1.1 302 Found\r\nLocation: https://release-assets.githubusercontent.com/x?a=1\r\nContent-Length: 0\r\n\r\n";
        let (head, rest) = read_head(&mut r).await.unwrap();
        assert_eq!(head.status, 302);
        assert_eq!(
            head.location.as_deref(),
            Some("https://release-assets.githubusercontent.com/x?a=1")
        );
        assert!(rest.is_empty());
        let mut r: &[u8] = b"HTTP/1.1 200 OK\r\n";
        assert!(read_head(&mut r).await.is_err());
    }

    #[tokio::test]
    async fn hashes_the_exact_body() {
        let (out, hash, seen) = body(
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello trailing",
            10,
        )
        .await
        .unwrap();
        assert_eq!(out, b"hello");
        assert_eq!(hash, <[u8; 32]>::from(Sha256::digest(b"hello")));
        assert_eq!(seen.last(), Some(&DownloadProgress { bytes: 5, total: 5 }));
    }

    #[tokio::test]
    async fn refuses_short_oversized_and_chunked_bodies() {
        assert!(
            body(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nhello", 10)
                .await
                .is_err()
        );
        assert!(matches!(
            body(
                b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\nhello world",
                10
            )
            .await,
            Err(AppError::Invalid(_))
        ));
        assert!(
            body(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
                10
            )
            .await
            .is_err()
        );
    }

    /// The real latest release: its SHA256SUMS lists this platform's installer,
    /// and the download matches it.
    #[tokio::test]
    #[ignore = "network: downloads a release from GitHub"]
    async fn live_download_matches_checksum() {
        let dir = std::env::temp_dir().join(format!("vaaradhi-update-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut last = DownloadProgress::default();
        let path = fetch_installer("0.1.0-beta.9", &dir, &mut |p| last = p)
            .await
            .unwrap();
        assert!(
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .ends_with(SUFFIX.unwrap())
        );
        assert_eq!(std::fs::metadata(&path).unwrap().len(), last.total);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
