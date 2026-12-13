//! Streaming row export: CSV (RFC 4180), a JSON array, SQL INSERT statements or a
//! Markdown table, written row by row so a
//! whole table never sits in memory. Drivers feed it through a shared [`Sink`];
//! the command that created it finishes it once the driver returns.

use std::io::{BufWriter, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;

use crate::error::{AppError, AppResult};
use crate::profiles::Engine;

/// Exports stop cleanly (and say so) past either limit.
pub const MAX_BYTES: u64 = 2 << 30;
pub const MAX_ROWS: u64 = 10_000_000;
const PROGRESS_EVERY: Duration = Duration::from_millis(250);

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Csv,
    Json,
    /// `INSERT` statements for [`InsertTarget`], [`INSERT_BATCH`] rows each.
    Sql,
    Markdown,
}

impl Format {
    pub fn extension(self) -> &'static str {
        match self {
            Format::Csv => "csv",
            Format::Json => "json",
            Format::Sql => "sql",
            Format::Markdown => "md",
        }
    }
}

/// Rows per `INSERT` statement in a SQL export.
pub const INSERT_BATCH: u64 = 100;

/// The table a SQL export inserts into, quoted for `engine`.
#[derive(Deserialize, Clone, Debug)]
pub struct InsertTarget {
    pub engine: Engine,
    /// Name parts, such as `[schema, table]`.
    pub table: Vec<String>,
}

impl InsertTarget {
    fn ident(&self, s: &str) -> String {
        match self.engine {
            Engine::Mysql => format!("`{}`", s.replace('`', "``")),
            _ => format!("\"{}\"", s.replace('"', "\"\"")),
        }
    }

    /// A string literal. MySQL treats a backslash as an escape by default.
    fn literal(&self, s: &str) -> String {
        let s = s.replace('\'', "''");
        match self.engine {
            Engine::Mysql => format!("'{}'", s.replace('\\', "\\\\")),
            _ => format!("'{s}'"),
        }
    }
}

#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub rows: u64,
    pub bytes: u64,
    pub truncated: bool,
}

type OnProgress = Box<dyn FnMut(Progress) + Send>;

/// Shared between the command (which finishes it) and the driver (which fills it).
pub type Sink = Arc<Mutex<RowWriter>>;

pub struct RowWriter {
    out: BufWriter<Box<dyn Write + Send>>,
    format: Format,
    columns: Option<Vec<String>>,
    insert: Option<InsertTarget>,
    /// SQL: `INSERT INTO t (cols) VALUES`, written at the start of each batch.
    insert_head: String,
    p: Progress,
    max_rows: u64,
    max_bytes: u64,
    on_progress: Option<OnProgress>,
    last: Instant,
}

impl RowWriter {
    pub fn new(out: Box<dyn Write + Send>, format: Format) -> Self {
        Self {
            out: BufWriter::with_capacity(1 << 16, out),
            format,
            columns: None,
            insert: None,
            insert_head: String::new(),
            p: Progress::default(),
            max_rows: MAX_ROWS,
            max_bytes: MAX_BYTES,
            on_progress: None,
            last: Instant::now(),
        }
    }

    /// The table a [`Format::Sql`] export inserts into (required for it).
    pub fn insert_into(mut self, target: Option<InsertTarget>) -> AppResult<Self> {
        if self.format == Format::Sql && target.as_ref().is_none_or(|t| t.table.is_empty()) {
            return Err(AppError::Invalid("a SQL export needs a table name"));
        }
        self.insert = target;
        Ok(self)
    }

    pub fn on_progress(mut self, f: impl FnMut(Progress) + Send + 'static) -> Self {
        self.on_progress = Some(Box::new(f));
        self
    }

    #[cfg(test)]
    fn limits(mut self, rows: u64, bytes: u64) -> Self {
        self.max_rows = rows;
        self.max_bytes = bytes;
        self
    }

    pub fn into_sink(self) -> Sink {
        Arc::new(Mutex::new(self))
    }

    pub fn format(&self) -> Format {
        self.format
    }

    /// Set the column names once, before any row. Duplicates get a numeric suffix
    /// so JSON objects keep every value.
    pub fn columns(&mut self, names: &[String]) -> AppResult<()> {
        if self.columns.is_some() {
            return Err(AppError::Invalid("export can only hold one result"));
        }
        let mut seen = std::collections::HashSet::new();
        let cols: Vec<String> = names
            .iter()
            .map(|n| {
                let mut name = n.clone();
                let mut i = 2;
                while !seen.insert(name.clone()) {
                    name = format!("{n}_{i}");
                    i += 1;
                }
                name
            })
            .collect();
        match self.format {
            Format::Csv => {
                let line = csv_line(cols.iter().map(|c| Some(c.as_str())));
                self.write(line.as_bytes())?;
            }
            Format::Markdown => {
                let head = md_line(names.iter().map(|c| Some(c.as_str())));
                let rule = md_line(names.iter().map(|_| Some("---")));
                self.write(format!("{head}{rule}").as_bytes())?;
            }
            Format::Sql => {
                let t = self
                    .insert
                    .as_ref()
                    .ok_or(AppError::Invalid("a SQL export needs a table name"))?;
                let table = t
                    .table
                    .iter()
                    .map(|p| t.ident(p))
                    .collect::<Vec<_>>()
                    .join(".");
                // The table's own names, not the de-duplicated JSON keys.
                let list = names
                    .iter()
                    .map(|c| t.ident(c))
                    .collect::<Vec<_>>()
                    .join(", ");
                self.insert_head = format!("INSERT INTO {table} ({list}) VALUES\n");
            }
            Format::Json => {}
        }
        self.columns = Some(cols);
        Ok(())
    }

    /// Room for another row? Marks the export truncated when not.
    fn admit(&mut self) -> bool {
        if self.p.rows >= self.max_rows || self.p.bytes >= self.max_bytes {
            self.p.truncated = true;
            return false;
        }
        true
    }

    /// Write one row. `Ok(false)` means a limit was reached: stop reading.
    pub fn row<'a>(
        &mut self,
        values: impl IntoIterator<Item = Option<&'a str>>,
    ) -> AppResult<bool> {
        if !self.admit() {
            return Ok(false);
        }
        let cols = self
            .columns
            .as_ref()
            .ok_or(AppError::Invalid("export columns missing"))?;
        let text = match self.format {
            Format::Csv => csv_line(values),
            Format::Markdown => md_line(values),
            Format::Sql => {
                let t = self.insert.as_ref().expect("checked in columns()");
                let vals = values
                    .into_iter()
                    .map(|v| v.map_or_else(|| "NULL".to_owned(), |s| t.literal(s)))
                    .collect::<Vec<_>>()
                    .join(", ");
                let lead = if self.p.rows.is_multiple_of(INSERT_BATCH) {
                    if self.p.rows > 0 {
                        self.write(b";\n\n")?;
                    }
                    self.insert_head.clone()
                } else {
                    ",\n".to_owned()
                };
                format!("{lead}({vals})")
            }
            Format::Json => {
                let mut obj = serde_json::Map::with_capacity(cols.len());
                for (name, v) in cols.iter().zip(values) {
                    obj.insert(
                        name.clone(),
                        v.map_or(Json::Null, |s| Json::String(s.to_owned())),
                    );
                }
                self.json_item(&Json::Object(obj))?
            }
        };
        self.write(text.as_bytes())?;
        self.counted()
    }

    /// Write one document as is (JSON exports of document stores).
    pub fn doc(&mut self, doc: &Json) -> AppResult<bool> {
        if self.format != Format::Json {
            return Err(AppError::Invalid("documents export as JSON only"));
        }
        if !self.admit() {
            return Ok(false);
        }
        let text = self.json_item(doc)?;
        self.write(text.as_bytes())?;
        self.counted()
    }

    fn json_item(&self, v: &Json) -> AppResult<String> {
        let lead = if self.p.rows == 0 { "[\n" } else { ",\n" };
        Ok(format!("{lead}{}", serde_json::to_string(v)?))
    }

    fn counted(&mut self) -> AppResult<bool> {
        self.p.rows += 1;
        if self.last.elapsed() >= PROGRESS_EVERY {
            self.last = Instant::now();
            let p = self.p;
            if let Some(f) = self.on_progress.as_mut() {
                f(p);
            }
        }
        Ok(true)
    }

    fn write(&mut self, b: &[u8]) -> AppResult<()> {
        self.out.write_all(b)?;
        self.p.bytes += b.len() as u64;
        Ok(())
    }

    /// Close the JSON array or last statement, flush, and report the final count.
    pub fn finish(&mut self) -> AppResult<Progress> {
        match self.format {
            Format::Json => {
                let tail: &[u8] = if self.p.rows == 0 { b"[]\n" } else { b"\n]\n" };
                self.write(tail)?;
            }
            Format::Sql if self.p.rows > 0 => self.write(b";\n")?,
            _ => {}
        }
        self.out.flush()?;
        let p = self.p;
        if let Some(f) = self.on_progress.as_mut() {
            f(p);
        }
        Ok(p)
    }
}

/// One CSV record with CRLF ending; NULL is an empty field.
fn csv_line<'a>(values: impl IntoIterator<Item = Option<&'a str>>) -> String {
    let mut line = String::new();
    for (i, v) in values.into_iter().enumerate() {
        if i > 0 {
            line.push(',');
        }
        let Some(v) = v else { continue };
        if v.contains([',', '"', '\n', '\r']) || v.starts_with(' ') || v.ends_with(' ') {
            line.push('"');
            line.push_str(&v.replace('"', "\"\""));
            line.push('"');
        } else {
            line.push_str(v);
        }
    }
    line.push_str("\r\n");
    line
}

/// One Markdown table row: `|` escaped, line breaks as `<br>`, NULL spelled out.
fn md_line<'a>(values: impl IntoIterator<Item = Option<&'a str>>) -> String {
    let mut line = String::from("|");
    for v in values {
        line.push(' ');
        match v {
            None => line.push_str("NULL"),
            // Backslashes first, so a value's own `\` can't cancel the `\|` added after it.
            Some(v) => line.push_str(
                &v.replace('\\', "\\\\")
                    .replace('|', "\\|")
                    .replace("\r\n", "<br>")
                    .replace(['\n', '\r'], "<br>"),
            ),
        }
        line.push_str(" |");
    }
    line.push('\n');
    line
}

/// Lock a sink; a poisoned lock only means a driver thread panicked mid-row.
pub fn lock(s: &Sink) -> std::sync::MutexGuard<'_, RowWriter> {
    s.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Default)]
    struct Buf(Arc<Mutex<Vec<u8>>>);
    impl Write for Buf {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl Buf {
        fn text(&self) -> String {
            String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
        }
    }

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn csv_quotes_per_rfc_4180() {
        let buf = Buf::default();
        let mut w = RowWriter::new(Box::new(buf.clone()), Format::Csv);
        w.columns(&names(&["id", "note"])).unwrap();
        w.row([Some("1"), Some("plain")]).unwrap();
        w.row([Some("2"), Some("a,b \"quoted\"\nline")]).unwrap();
        w.row([Some("3"), None]).unwrap();
        w.row([Some(" pad"), Some("")]).unwrap();
        let p = w.finish().unwrap();
        assert_eq!(
            buf.text(),
            "id,note\r\n1,plain\r\n2,\"a,b \"\"quoted\"\"\nline\"\r\n3,\r\n\" pad\",\r\n"
        );
        assert_eq!(p.rows, 4);
        assert_eq!(p.bytes, buf.text().len() as u64);
        assert!(!p.truncated);
    }

    #[test]
    fn json_is_a_valid_array_with_unique_keys() {
        let buf = Buf::default();
        let mut w = RowWriter::new(Box::new(buf.clone()), Format::Json);
        w.columns(&names(&["id", "id", "s"])).unwrap();
        w.row([Some("1"), Some("2"), Some("x\"y\n")]).unwrap();
        w.row([None, Some("4"), None]).unwrap();
        w.finish().unwrap();
        let v: Json = serde_json::from_str(&buf.text()).unwrap();
        assert_eq!(
            v,
            serde_json::json!([
                { "id": "1", "id_2": "2", "s": "x\"y\n" },
                { "id": null, "id_2": "4", "s": null },
            ])
        );
    }

    #[test]
    fn empty_json_export_is_an_empty_array() {
        let buf = Buf::default();
        let mut w = RowWriter::new(Box::new(buf.clone()), Format::Json);
        w.columns(&names(&["a"])).unwrap();
        w.finish().unwrap();
        assert_eq!(
            serde_json::from_str::<Json>(&buf.text()).unwrap(),
            serde_json::json!([])
        );
    }

    #[test]
    fn documents_export_as_json_only() {
        let buf = Buf::default();
        let mut w = RowWriter::new(Box::new(buf.clone()), Format::Json);
        w.doc(&serde_json::json!({ "_id": 1, "tags": ["a"] }))
            .unwrap();
        w.doc(&serde_json::json!({ "_id": 2 })).unwrap();
        w.finish().unwrap();
        let v: Json = serde_json::from_str(&buf.text()).unwrap();
        assert_eq!(v.as_array().unwrap().len(), 2);
        let mut csv = RowWriter::new(Box::new(Buf::default()), Format::Csv);
        assert!(csv.doc(&serde_json::json!({})).is_err());
    }

    #[test]
    fn stops_cleanly_at_the_limits() {
        let buf = Buf::default();
        let mut w = RowWriter::new(Box::new(buf.clone()), Format::Json).limits(2, u64::MAX);
        w.columns(&names(&["a"])).unwrap();
        assert!(w.row([Some("1")]).unwrap());
        assert!(w.row([Some("2")]).unwrap());
        assert!(!w.row([Some("3")]).unwrap());
        let p = w.finish().unwrap();
        assert_eq!((p.rows, p.truncated), (2, true));
        assert_eq!(
            serde_json::from_str::<Json>(&buf.text())
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            2
        );

        let mut w = RowWriter::new(Box::new(Buf::default()), Format::Csv).limits(u64::MAX, 10);
        w.columns(&names(&["a"])).unwrap();
        assert!(w.row([Some("0123456789")]).unwrap());
        assert!(!w.row([Some("x")]).unwrap());
        assert!(w.finish().unwrap().truncated);
    }

    #[test]
    fn rows_need_columns_and_one_result_only() {
        let mut w = RowWriter::new(Box::new(Buf::default()), Format::Csv);
        assert!(w.row([Some("1")]).is_err());
        w.columns(&names(&["a"])).unwrap();
        assert!(w.columns(&names(&["b"])).is_err());
    }

    #[test]
    fn reports_progress_at_the_end() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let mut w = RowWriter::new(Box::new(Buf::default()), Format::Csv)
            .on_progress(move |p| s.lock().unwrap().push(p));
        w.columns(&names(&["a"])).unwrap();
        w.row([Some("1")]).unwrap();
        w.finish().unwrap();
        assert_eq!(seen.lock().unwrap().last().unwrap().rows, 1);
    }

    fn target(engine: Engine, table: &[&str]) -> Option<InsertTarget> {
        Some(InsertTarget {
            engine,
            table: names(table),
        })
    }

    fn sql(engine: Engine, table: &[&str], cols: &[&str], rows: &[Vec<Option<&str>>]) -> String {
        let buf = Buf::default();
        let mut w = RowWriter::new(Box::new(buf.clone()), Format::Sql)
            .insert_into(target(engine, table))
            .unwrap();
        w.columns(&names(cols)).unwrap();
        for r in rows {
            w.row(r.iter().copied()).unwrap();
        }
        w.finish().unwrap();
        buf.text()
    }

    #[test]
    fn sql_quotes_names_and_values_per_dialect() {
        let rows = [vec![Some("1"), Some("O'Brien \\ \"x\""), None]];
        assert_eq!(
            sql(
                Engine::Postgres,
                &["public", "my \"t\""],
                &["id", "name", "note"],
                &rows
            ),
            "INSERT INTO \"public\".\"my \"\"t\"\"\" (\"id\", \"name\", \"note\") VALUES\n('1', 'O''Brien \\ \"x\"', NULL);\n"
        );
        assert_eq!(
            sql(
                Engine::Mysql,
                &["shop", "a`b"],
                &["id", "name", "note"],
                &rows
            ),
            "INSERT INTO `shop`.`a``b` (`id`, `name`, `note`) VALUES\n('1', 'O''Brien \\\\ \"x\"', NULL);\n"
        );
    }

    #[test]
    fn sql_batches_rows_and_needs_a_table() {
        let rows: Vec<Vec<Option<&str>>> = (0..INSERT_BATCH + 1).map(|_| vec![Some("v")]).collect();
        let text = sql(Engine::Sqlite, &["t"], &["c"], &rows);
        assert_eq!(
            text.matches("INSERT INTO \"t\" (\"c\") VALUES\n").count(),
            2
        );
        assert_eq!(text.matches(';').count(), 2);
        assert!(text.ends_with("('v');\n"));
        // No rows: an empty file, not a dangling INSERT.
        assert_eq!(sql(Engine::Sqlite, &["t"], &["c"], &[]), "");
        let refused = RowWriter::new(Box::new(Buf::default()), Format::Sql).insert_into(None);
        assert!(matches!(refused, Err(AppError::Invalid(_))));
    }

    #[test]
    fn sql_export_round_trips_through_sqlite() {
        let rows = [
            vec![Some("1"), Some("it's"), None],
            vec![Some("2"), Some("line\nbreak; -- not a comment"), Some("")],
            vec![Some("3"), Some("emoji 🎉 \\n"), Some("x")],
        ];
        let rows: Vec<_> = rows.iter().cycle().take(250).cloned().collect();
        let text = sql(Engine::Sqlite, &["main", "t"], &["id", "a", "b"], &rows);
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE t (id TEXT, a TEXT, b TEXT)")
            .unwrap();
        db.execute_batch(&text).unwrap();
        let mut stmt = db.prepare("SELECT id, a, b FROM t").unwrap();
        let got: Vec<(String, String, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(got.len(), 250);
        for (g, want) in got.iter().zip(&rows) {
            assert_eq!(Some(g.0.as_str()), want[0]);
            assert_eq!(Some(g.1.as_str()), want[1]);
            assert_eq!(g.2.as_deref(), want[2]);
        }
    }

    #[test]
    fn markdown_escapes_pipes_and_line_breaks() {
        let buf = Buf::default();
        let mut w = RowWriter::new(Box::new(buf.clone()), Format::Markdown);
        w.columns(&names(&["id", "a|b"])).unwrap();
        w.row([Some("1"), Some("x|y\r\nz\nw")]).unwrap();
        w.row([Some("2"), None]).unwrap();
        w.row([Some("3"), Some("a\\|b\\")]).unwrap();
        w.finish().unwrap();
        assert_eq!(
            buf.text(),
            "| id | a\\|b |\n| --- | --- |\n| 1 | x\\|y<br>z<br>w |\n| 2 | NULL |\n| 3 | a\\\\\\|b\\\\ |\n"
        );
        assert!(matches!(w.doc(&Json::Null), Err(AppError::Invalid(_))));
    }
}
