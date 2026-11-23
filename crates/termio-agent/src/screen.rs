//! The emulator's screen as protocol rows: runs of equally styled text.

use termio_proto::{Row, Run};
use termio_vt::{CellView, Color, Theme, Vt};

fn rgb(color: Color) -> u32 {
    (color.r as u32) << 16 | (color.g as u32) << 8 | color.b as u32
}

fn flags(cell: &CellView) -> u8 {
    cell.bold as u8 | (cell.italic as u8) << 1 | (cell.underline as u8) << 2 | (cell.strikeout as u8) << 3
}

/// One row as runs, without the trailing blank cells a line usually ends with.
pub fn row(cells: &[CellView], theme: &Theme) -> Row {
    let mut runs: Row = Vec::new();
    for cell in cells.iter().filter(|cell| !cell.spacer) {
        let (fg, bg, style) = (rgb(cell.fg), rgb(cell.bg), flags(cell));
        let ch = if cell.ch == '\0' { ' ' } else { cell.ch };
        match runs.last_mut() {
            Some(run) if run.fg == fg && run.bg == bg && run.flags == style => run.text.push(ch),
            _ => runs.push(Run { text: ch.to_string(), fg, bg, flags: style }),
        }
        if let (Some(mark), Some(run)) = (cell.combining, runs.last_mut()) {
            run.text.push(mark);
        }
    }
    let background = rgb(theme.background);
    while let Some(run) = runs.last_mut() {
        if run.bg != background || run.flags & 0b1100 != 0 {
            break;
        }
        let kept = run.text.trim_end_matches(' ').len();
        if kept == 0 {
            runs.pop();
        } else {
            run.text.truncate(kept);
            break;
        }
    }
    runs
}

/// Every visible row and the cursor.
pub fn snapshot(vt: &Vt) -> (Vec<Row>, Option<(u16, u16)>) {
    let theme = vt.theme();
    let (_, lines) = vt.size();
    let mut cells = Vec::new();
    let rows = (0..lines)
        .map(|line| {
            vt.row(line, &mut cells);
            row(&cells, &theme)
        })
        .collect();
    (rows, vt.cursor().map(|cursor| (cursor.line as u16, cursor.column as u16)))
}

/// The rows that scrolled into the emulator's history since the last call, oldest first. The
/// history is emptied: it only holds what the next frame has not sent yet.
pub fn scrolled(vt: &mut Vt) -> Vec<Row> {
    let theme = vt.theme();
    let mut cells = Vec::new();
    let rows = (1..=vt.history() as i32)
        .rev()
        .map(|back| {
            vt.grid_row(-back, &mut cells);
            row(&cells, &theme)
        })
        .collect();
    vt.clear_history();
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_protocol_knows_the_agent_palette() {
        let theme = Theme::default();
        assert_eq!(termio_proto::AGENT_FOREGROUND, rgb(theme.foreground));
        assert_eq!(termio_proto::AGENT_BACKGROUND, rgb(theme.background));
        assert_eq!(termio_proto::AGENT_ANSI.to_vec(), theme.ansi.iter().map(|&color| rgb(color)).collect::<Vec<_>>());
    }

    #[test]
    fn rows_become_runs_without_trailing_blanks() {
        let mut vt = Vt::new(20, 3, Theme::default(), 0);
        vt.feed("hi \x1b[31mred\x1b[0m 日本  ".as_bytes());
        let (rows, cursor) = snapshot(&vt);
        let texts: Vec<&str> = rows[0].iter().map(|run| run.text.as_str()).collect();
        assert_eq!(texts, ["hi ", "red", " 日本"]);
        assert_eq!(rows[0][1].fg, rgb(Theme::default().ansi[1]));
        assert!(rows[1].is_empty() && rows[2].is_empty());
        // "hi " 3 + "red" 3 + " " 1 + two wide characters 4 + "  " 2.
        assert_eq!(cursor, Some((0, 13)));
    }

    /// What the client sees must be what the agent's emulator holds: replaying a frame into a
    /// fresh emulator reproduces the text and colours.
    #[test]
    fn a_replayed_frame_reproduces_the_screen() {
        let mut source = Vt::new(30, 4, Theme::default(), 0);
        source.feed(b"\x1b[1;32mok\x1b[0m done\r\n\x1b[44m blue \x1b[0m\r\nlast");
        let (rows, cursor) = snapshot(&source);
        let frame = termio_proto::Frame { seq: 1, columns: 30, lines: 4, full: true, scrolled: Vec::new(), rows: rows.iter().cloned().enumerate().map(|(i, r)| (i as u16, r)).collect(), cursor, title: None, input_seq: 0 };
        let mut client = Vt::new(30, 4, Theme::default(), 0);
        client.feed(&termio_proto::replay(&frame));
        for line in 0..4 {
            assert_eq!(client.row_text(line), source.row_text(line));
        }
        assert_eq!(snapshot(&client).0, rows, "colours and styles survive too");
        assert_eq!(client.cursor().map(|c| (c.line as u16, c.column as u16)), cursor);
    }

    /// Output that scrolls off the agent's screen lands in the client's scrollback, in order,
    /// over as many frames as it takes; the agent keeps none of it.
    #[test]
    fn scrolled_rows_reach_the_client_history() {
        let mut source = Vt::new(20, 3, Theme::default(), 100);
        let mut client = Vt::new(20, 3, Theme::default(), 100);
        let send = |source: &mut Vt, client: &mut Vt, full: bool| {
            let scrolled = scrolled(source);
            let (rows, cursor) = snapshot(source);
            let frame = termio_proto::Frame { seq: 1, columns: 20, lines: 3, full, scrolled, rows: rows.into_iter().enumerate().map(|(i, r)| (i as u16, r)).collect(), cursor, title: None, input_seq: 0 };
            client.feed(&termio_proto::replay(&frame));
        };
        source.feed(b"one\r\ntwo");
        send(&mut source, &mut client, true);
        source.feed(b"\r\nthree\r\n\x1b[32mfour\x1b[0m\r\nfive\r\nsix");
        send(&mut source, &mut client, false);
        assert_eq!(source.history(), 0, "the agent emptied its history");
        source.feed(b"\r\nseven");
        send(&mut source, &mut client, false);
        let text = |vt: &Vt, line: i32| {
            let mut cells = Vec::new();
            vt.grid_row(line, &mut cells);
            cells.iter().map(|c| c.ch).collect::<String>().trim_end().to_owned()
        };
        let all: Vec<String> = (-(client.history() as i32)..3).map(|line| text(&client, line)).collect();
        assert_eq!(all, ["one", "two", "three", "four", "five", "six", "seven"]);
        let mut cells = Vec::new();
        client.grid_row(-1, &mut cells);
        assert_eq!(cells[0].fg, Theme::default().ansi[2], "history keeps its colours");
    }
}
