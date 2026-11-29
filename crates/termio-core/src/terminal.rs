//! A terminal session: the emulator fed by a transport, painted cell by cell, with keyboard,
//! paste and pointer input encoded for the program on the other end.

use crate::clipboard::{Clipboard, HostClipboard};
use crate::events;
use crate::session::{KeyEvent, MOD_ALT, MOD_CTRL, MOD_META, MOD_SHIFT, PointerEvent, PointerPhase, Select, SelectionView, Session};
use crate::surface::{Invalidator, Scene};
use serde_json::json;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use termio_render::{Canvas, FontMetrics, Fonts, GlyphStyle, Rect, Rgb};
use termio_transport::{Sink, Transport};
use termio_vt::{
    CellView, Color, CursorShape, CursorView, Damage, KeyMods, MouseAction, SelectionKind, Theme, Vt, VtEvent, encode_key, encode_mouse,
};
use unicode_width::UnicodeWidthChar;

/// Font size and inner margin, in layout pixels.
const FONT_SIZE: f32 = 13.0;

/// The terminal font size in layout pixels, set from the appearance settings (bits of an f32).
static FONT_SIZE_BITS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);


/// Terminal preferences from the settings screen, shared by every session.
pub struct Prefs {
    pub theme: Theme,
    /// Overrides the shape programs leave at the default block.
    pub cursor: Option<CursorShape>,
    /// Space around the grid, in layout pixels.
    pub padding: f32,
}

static PREFS: std::sync::Mutex<Option<Prefs>> = std::sync::Mutex::new(None);

pub fn set_prefs(prefs: Prefs) {
    *PREFS.lock().unwrap_or_else(|p| p.into_inner()) = Some(prefs);
}

fn with_prefs<R>(action: impl FnOnce(Option<&Prefs>) -> R) -> R {
    action(PREFS.lock().unwrap_or_else(|p| p.into_inner()).as_ref())
}

/// A colour scheme by name; unknown names give the default.
pub fn named_theme(name: &str) -> Theme {
    let hex = |values: [u32; 20]| {
        let mut ansi = [Color::hex(0); 16];
        for (slot, value) in ansi.iter_mut().zip(&values[4..]) {
            *slot = Color::hex(*value);
        }
        Theme { foreground: Color::hex(values[0]), background: Color::hex(values[1]), cursor: Color::hex(values[2]), selection: Color::hex(values[3]), ansi }
    };
    match name {
        "dracula" => hex([0xf8f8f2, 0x282a36, 0xf8f8f2, 0x44475a, 0x21222c, 0xff5555, 0x50fa7b, 0xf1fa8c, 0xbd93f9, 0xff79c6, 0x8be9fd, 0xf8f8f2, 0x6272a4, 0xff6e6e, 0x69ff94, 0xffffa5, 0xd6acff, 0xff92df, 0xa4ffff, 0xffffff]),
        "solarized" => hex([0x93a1a1, 0x002b36, 0x93a1a1, 0x073642, 0x073642, 0xdc322f, 0x859900, 0xb58900, 0x268bd2, 0xd33682, 0x2aa198, 0xeee8d5, 0x586e75, 0xcb4b16, 0x859900, 0xb58900, 0x268bd2, 0x6c71c4, 0x2aa198, 0xfdf6e3]),
        "gruvbox" => hex([0xebdbb2, 0x282828, 0xebdbb2, 0x504945, 0x282828, 0xcc241d, 0x98971a, 0xd79921, 0x458588, 0xb16286, 0x689d6a, 0xa89984, 0x928374, 0xfb4934, 0xb8bb26, 0xfabd2f, 0x83a598, 0xd3869b, 0x8ec07c, 0xebdbb2]),
        "light" => hex([0x24292f, 0xffffff, 0x24292f, 0xb6d6fd, 0x24292f, 0xcf222e, 0x116329, 0x7d4e00, 0x0969da, 0x8250df, 0x1b7c83, 0x6e7781, 0x57606a, 0xa40e26, 0x1a7f37, 0x633c01, 0x218bff, 0xa475f9, 0x3192aa, 0x8c959f]),
        _ => Theme::default(),
    }
}

pub fn set_font_size(size: f32) {
    FONT_SIZE_BITS.store(size.clamp(8.0, 32.0).to_bits(), std::sync::atomic::Ordering::Relaxed);
}

fn font_size() -> f32 {
    match FONT_SIZE_BITS.load(std::sync::atomic::Ordering::Relaxed) {
        0 => FONT_SIZE,
        bits => f32::from_bits(bits),
    }
}
const PADDING: f32 = 6.0;
const SCROLLBACK: usize = 10_000;
/// Tarve reports the wheel in layout pixels: 100 per notch, which scrolls three lines.
const WHEEL_NOTCH_PIXELS: f32 = 100.0;
const WHEEL_LINES_PER_NOTCH: f32 = 3.0;
const MULTI_CLICK: Duration = Duration::from_millis(400);

fn rgb(color: Color) -> Rgb {
    Rgb(color.r, color.g, color.b)
}

fn key_mods(bits: u32) -> KeyMods {
    KeyMods { shift: bits & MOD_SHIFT != 0, alt: bits & MOD_ALT != 0, ctrl: bits & MOD_CTRL != 0 }
}

struct Click {
    at: Instant,
    line: usize,
    column: usize,
    count: u8,
}

/// Local echo after mosh's prediction engine: keys that edit the input line are drawn at once,
/// exactly as the shell will draw them, and the server's echo replaces them a round trip later.
/// Guesses come in groups (mosh's epochs). Enter, any key whose effect cannot be guessed, and
/// a wrong guess start a new group, and a group is drawn only once the server has drawn one of
/// its guesses where it was guessed. A password prompt never echoes, so what is typed at it is
/// never drawn, and neither are the keys of a vi-mode shell's command mode.
#[derive(Default)]
struct Predict {
    enabled: bool,
    /// The group new guesses join, and the newest group the server has confirmed.
    group: u64,
    confirmed: u64,
    /// The link is slow enough for guesses to be worth drawing (mosh's SRTT trigger).
    slow: bool,
    /// The visible line every guess is on.
    line: usize,
    guesses: Vec<Guess>,
    /// Cursor columns, oldest first, each with the keystroke that leaves the cursor there and its
    /// group; the first is where the server's cursor was when guessing started.
    path: Vec<(u64, usize, u64)>,
    /// Keystrokes the server has not shown yet, with when each was typed.
    stamps: VecDeque<(u64, Instant)>,
    epoch: u64,
    /// Lines to repaint because a guess appeared or went away.
    stale: Vec<usize>,
    /// Keys were typed since the line started, so text left of the cursor is not just the prompt.
    edited: bool,
    /// The line ended and the server has not answered since: the next prompt is not drawn yet.
    waiting: bool,
    /// Keys were typed while waiting, so the text left of the cursor holds more than the prompt.
    typed_ahead: bool,
    /// One of them did more than append a character.
    ahead_moved: bool,
    /// How many characters they appended.
    ahead_inserts: usize,
    /// The prompt Ctrl+L redraws, word for word: where the input starts once it is back.
    redrawn: Option<String>,
    /// The line ended in a way that leaves an empty input at the next prompt.
    fresh: bool,
    /// The first input cell, and the column after the last input character while it is known.
    /// Edits move only the input, never what the shell drew after it (a right prompt, a hint).
    home: Option<(usize, usize)>,
    end: Option<usize>,
    /// Where the confirmed group was confirmed: a grid line and the text before a column of it.
    /// Over SSH no acknowledgement tells when the server has read a key (mosh has one), so once
    /// the server draws something else there it has moved on without a key, perhaps to a
    /// password prompt, and nothing is drawn until it echoes again.
    anchor: Option<(usize, usize, String)>,
    /// Echo round trips, smoothed as RFC 6298 smooths TCP's.
    srtt: Option<Duration>,
    rttvar: Duration,
    /// When the timer that repaints for an overdue guess fires.
    armed: Option<Instant>,
    /// RFC 6298 §5.5: each expiry doubles the timeout until a round trip is measured again.
    backoff: u32,
    /// Where the server's cursor was after its last output.
    last_cursor: Option<(usize, usize)>,
    /// The newest keystroke before a key that was not guessed and may have erased input, and
    /// when that key was sent.
    barrier: Option<(u64, Instant)>,
    /// mosh's glitch trigger: set by a guess outstanding for the glitch time, it keeps guesses
    /// drawn on a fast link until that many quick confirmations wear it down.
    glitch: u32,
    quick_at: Option<Instant>,
}

/// A cell as the server is expected to draw it.
struct Guess {
    column: usize,
    cell: CellView,
    /// What the cell may still show while the server catches up: what it showed before, then
    /// every earlier guess for it.
    before: Vec<char>,
    epoch: u64,
    group: u64,
    /// The character typed or erased, rather than input the edit moved along.
    hard: bool,
}

/// mosh's thresholds, held against its send interval (half the smoothed round trip, kept within
/// 20–250 ms): guesses are drawn above the high mark and stop at the low mark with nothing
/// drawn; a guess outstanding for the glitch time arms the glitch trigger for that many quick
/// confirmations, at most one per repair interval.
const SLOW_HIGH: Duration = Duration::from_millis(30);
const SLOW_LOW: Duration = Duration::from_millis(20);
const GLITCH: Duration = Duration::from_millis(250);
const GLITCH_REPAIR_COUNT: u32 = 10;
const GLITCH_REPAIR_INTERVAL: Duration = Duration::from_millis(150);

/// The keys mosh predicts. Home, End and Delete are left out as mosh leaves them: shells bind
/// them differently (a stock zsh inserts `~` for Delete).
#[derive(Clone, Copy)]
enum Edit {
    Insert(char),
    Erase,
    Left,
    Right,
}

/// What sudo-rs and `pwfeedback` draw for each key of a password: it proves no echo.
const MASK: char = '*';

fn norm(ch: char) -> char {
    if ch == '\0' { ' ' } else { ch }
}

impl Predict {
    fn new() -> Self {
        // The first prompt starts with an empty input, as one after Enter does; the link counts
        // as slow until a round trip is measured, as mosh starts out.
        Self { group: 1, slow: true, fresh: true, ..Self::default() }
    }

    /// Guesses from here on are drawn only once the server confirms one of them.
    fn become_tentative(&mut self) {
        self.group += 1;
    }

    /// Whether guesses of `group` may be drawn now.
    fn shows(&self, group: u64) -> bool {
        group <= self.confirmed && (self.slow || self.glitch > 0)
    }

    fn withdraw(&mut self) {
        self.stale.push(self.line);
        self.guesses.clear();
        self.path.clear();
        self.stamps.clear();
        self.end = None;
        self.anchor = None;
        self.barrier = None;
        self.become_tentative();
    }

    /// The server stayed silent past the timeout.
    fn expire(&mut self) {
        self.backoff = (self.backoff + 1).min(6);
        self.withdraw();
    }

    /// Drops the guesses of tentative group `group` and later, which the server contradicted,
    /// keeping those of confirmed groups (mosh's kill_epoch).
    fn kill(&mut self, group: u64) {
        self.stale.push(self.line);
        self.guesses.retain(|guess| guess.group < group);
        self.path.retain(|&(_, _, of)| of < group);
        let (guesses, path) = (&self.guesses, &self.path);
        self.stamps.retain(|&(epoch, _)| guesses.iter().any(|guess| guess.epoch == epoch) || path.iter().any(|&(of, _, _)| of == epoch));
        if self.guesses.is_empty() && self.path.len() <= 1 {
            self.path.clear();
            self.barrier = None;
        }
        self.end = None;
        self.become_tentative();
    }

    /// The input line is no longer where it was: forget it.
    fn lose_line(&mut self) {
        self.withdraw();
        self.home = None;
    }

    /// How long a guess may wait for the server: RFC 6298's retransmission timeout over the echo
    /// round trips seen, never under its one second, doubled per expiry and at most 60 s.
    fn timeout(&self) -> Duration {
        let base = self.srtt.map_or(Duration::from_secs(1), |srtt| (srtt + self.rttvar * 4).max(Duration::from_secs(1)));
        (base * 2u32.pow(self.backoff)).min(Duration::from_secs(60))
    }

    fn sample(&mut self, rtt: Duration) {
        self.backoff = 0;
        if rtt < GLITCH && self.glitch > 0 && self.quick_at.is_none_or(|at| at.elapsed() >= GLITCH_REPAIR_INTERVAL) {
            self.glitch -= 1;
            self.quick_at = Some(Instant::now());
        }
        match self.srtt {
            None => {
                self.srtt = Some(rtt);
                self.rttvar = rtt / 2;
            }
            Some(srtt) => {
                self.rttvar = (self.rttvar * 3 + srtt.abs_diff(rtt)) / 4;
                self.srtt = Some((srtt * 7 + rtt) / 8);
            }
        }
        let interval = (self.srtt.unwrap_or(rtt) / 2).clamp(Duration::from_millis(20), Duration::from_millis(250));
        if interval > SLOW_HIGH {
            self.slow = true;
        } else if interval <= SLOW_LOW && self.guesses.is_empty() {
            self.slow = false;
        }
    }

    /// Where the cursor is drawn: after the newest guess that may be drawn.
    fn cursor(&self) -> Option<(usize, usize)> {
        self.path.iter().skip(1).rev().find(|&&(_, _, group)| self.shows(group)).map(|&(_, column, _)| (self.line, column))
    }
}

impl State {
    /// The text of grid line `line` before `column`.
    fn prefix(&self, line: usize, column: usize) -> String {
        self.vt.grid_chars(line as i32).into_iter().take(column).map(norm).collect()
    }

    /// The cursor's grid line, while it is shown.
    fn cursor_line(&self) -> Option<usize> {
        self.vt.cursor().and_then(|cursor| cursor.line.checked_sub(self.vt.display_offset()))
    }

    /// Keeps the confirmation only while the line it was earned on still starts as it did; the
    /// same start on the cursor's new line (a redrawn screen) carries it there.
    fn hold_anchor(&mut self) {
        let Some((line, column, text)) = self.predict.anchor.clone() else { return };
        let Some(here) = self.cursor_line() else { return };
        if here == line && self.prefix(line, column) == text {
            return;
        }
        if self.predict.path.is_empty() && self.prefix(here, column) == text {
            self.predict.anchor = Some((here, column, text));
            if let Some(home) = &mut self.predict.home {
                home.0 = here;
            }
            self.predict.end = None;
            return;
        }
        self.predict.lose_line();
    }

    /// Line `line` as painted: the grid, with the guesses on it once they may be shown.
    fn painted_row(&self, line: usize, cells: &mut Vec<CellView>) {
        self.vt.row(line, cells);
        if line == self.predict.line + self.vt.display_offset() {
            for guess in self.predict.guesses.iter().filter(|guess| self.predict.shows(guess.group)) {
                if let Some(cell) = cells.get_mut(guess.column) {
                    *cell = guess.cell;
                }
            }
        }
    }

    /// Line `line` with every guess on it, shown or not: what the next edit starts from.
    fn guessed_row(&self, line: usize) -> Vec<CellView> {
        let mut cells = Vec::new();
        self.vt.row(line, &mut cells);
        if line == self.predict.line {
            for guess in &self.predict.guesses {
                if let Some(cell) = cells.get_mut(guess.column) {
                    *cell = guess.cell;
                }
            }
        }
        cells
    }

    fn predict_key(&mut self, key: &str, mods: KeyMods, alternate_screen: bool) {
        if !self.predict.enabled {
            return;
        }
        self.predict.typed_ahead |= self.predict.waiting;
        // Full-screen programs draw their own input anywhere on the screen.
        if alternate_screen {
            return self.predict.withdraw();
        }
        self.start_line();
        let plain = !mods.ctrl && !mods.alt;
        let empty = self.predict.end.is_some() && self.predict.end == self.predict.home.map(|(_, home)| home);
        let mut chars = key.chars();
        let edit = match (chars.next(), chars.next()) {
            // Ctrl+L on an empty input redraws the same prompt at the top: the line starts over.
            (Some(ch), None) if mods.ctrl && !mods.alt && empty && ch.eq_ignore_ascii_case(&'l') => {
                let prompt = self.predict.home.map(|(line, column)| self.prefix(line, column));
                self.end_line(true);
                self.predict.redrawn = prompt;
                return;
            }
            // AltGr arrives as Ctrl+Alt and is sent as text, as encode_key does.
            (Some(ch), None) if plain || (mods.ctrl && mods.alt && !ch.is_ascii_alphabetic()) => (!ch.is_control()).then_some(Edit::Insert(ch)),
            // Ctrl+C, Ctrl+J and Ctrl+M leave an empty prompt; Ctrl+U and Ctrl+O may not.
            (Some(ch), None) if mods.ctrl && !mods.alt && matches!(ch.to_ascii_lowercase(), 'c' | 'j' | 'm' | 'u' | 'o') => {
                // Shells send nothing for Ctrl+U on an empty input: the prompt is already there.
                self.end_line(matches!(ch.to_ascii_lowercase(), 'c' | 'j' | 'm'));
                self.predict.waiting = !(ch.eq_ignore_ascii_case(&'u') && empty);
                return;
            }
            _ if key == "Enter" => return self.end_line(true),
            _ if plain && !mods.shift => match key {
                "Backspace" => Some(Edit::Erase),
                "ArrowLeft" => Some(Edit::Left),
                "ArrowRight" => Some(Edit::Right),
                _ => None,
            },
            _ => None,
        };
        if self.predict.waiting {
            // Counted in cells: a character of any other width leaves the input's end unknown.
            match edit {
                Some(Edit::Insert(ch)) if ch.width() == Some(1) => self.predict.ahead_inserts += 1,
                _ => self.predict.ahead_moved = true,
            }
        }
        if !edit.is_some_and(|edit| self.edit(edit)) {
            self.unknown();
        }
    }

    /// Pasted text is typed input too, unless it runs commands.
    fn predict_text(&mut self, text: &str) {
        if !self.predict.enabled {
            return;
        }
        self.predict.typed_ahead |= self.predict.waiting;
        if self.predict.waiting {
            self.predict.ahead_moved |= text.chars().any(|ch| ch.width() != Some(1));
            self.predict.ahead_inserts += text.chars().count();
        }
        if self.vt.modes().alternate_screen {
            return self.predict.withdraw();
        }
        self.start_line();
        if text.contains('\r') {
            return self.end_line(false);
        }
        if text.chars().any(char::is_control) || !text.chars().all(|ch| self.edit(Edit::Insert(ch))) {
            self.unknown();
        }
    }

    /// The input line is done with: the next one may be a password prompt. The guesses before
    /// it stay drawn until the server's echo replaces them.
    fn end_line(&mut self, fresh: bool) {
        let predict = &mut self.predict;
        predict.become_tentative();
        predict.home = None;
        predict.end = None;
        predict.anchor = None;
        predict.barrier = None;
        predict.edited = false;
        predict.fresh = fresh;
        predict.waiting = true;
        predict.typed_ahead = false;
        predict.ahead_moved = false;
        predict.ahead_inserts = 0;
        predict.redrawn = None;
    }

    /// A key whose effect cannot be guessed (Tab, history, Escape into a vi command mode): the
    /// guesses before it stay, and those after it wait for the server to confirm one of them.
    fn unknown(&mut self) {
        let predict = &mut self.predict;
        // Typed before the prompt is back: the line has not started yet.
        if !predict.waiting {
            predict.edited = true;
        }
        predict.end = None;
        if !predict.path.is_empty() {
            predict.barrier = Some((predict.epoch, Instant::now()));
        }
        predict.become_tentative();
    }

    /// Where the next key acts: after the newest guess, or at the server's cursor.
    fn next_at(&self) -> Option<(usize, usize)> {
        let cursor = self.vt.cursor()?;
        Some(match self.predict.path.last() {
            Some(&(_, column, _)) => (self.predict.line, column),
            None => (cursor.line, cursor.column),
        })
    }

    /// The first key, of any kind, at a prompt the server has drawn: the input starts here.
    fn start_line(&mut self) {
        if self.predict.edited || self.predict.waiting {
            return;
        }
        let Some((line, column)) = self.next_at() else { return };
        let prompt = self.prefix(line, column);
        // Keys typed where no prompt is drawn yet end up left of the cursor once it is.
        if prompt.trim().is_empty() {
            self.predict.typed_ahead = true;
            return;
        }
        self.predict.edited = true;
        let redrawn = self.predict.redrawn.take();
        if !std::mem::take(&mut self.predict.typed_ahead) {
            self.predict.home = Some((line, column));
            self.predict.end = self.predict.fresh.then_some(column);
        } else if let Some(redrawn) = redrawn.filter(|redrawn| prompt.starts_with(redrawn.as_str())) {
            // The same prompt is back with the keys typed meanwhile after it. If they only added
            // characters and every one has been echoed, the cursor is at the end of the input.
            let home = redrawn.chars().count();
            self.predict.home = Some((line, home));
            self.predict.end = (!self.predict.ahead_moved && column - home == self.predict.ahead_inserts).then_some(column);
        }
    }

    /// Guesses what an editing key does to the input line; false when that cannot be known.
    fn edit(&mut self, edit: Edit) -> bool {
        // The next prompt is not drawn yet, so there is nowhere to guess.
        if self.predict.waiting {
            return false;
        }
        let Some((line, column)) = self.next_at() else { return false };
        let (columns, _) = self.vt.size();
        let row = self.guessed_row(line);
        if column >= row.len() {
            return false;
        }
        let home = self.predict.home.filter(|&(home_line, _)| home_line == line).map(|(_, home)| home);
        let end = self.predict.end.filter(|_| home.is_some());
        let blank = |column: usize| norm(row[column].ch) == ' ';
        // With the input's end unknown, only a blank that is not a space between words (a blank
        // after it too) is taken for the end of the input.
        let at_end = |column: usize| blank(column) && (column + 1 >= row.len() || blank(column + 1));
        let narrow =|from: usize, to: usize| row[from..to].iter().all(|cell| !cell.wide && !cell.spacer);
        let foreground = self.vt.theme().foreground;
        let plain = |cell: CellView, ch: char| CellView {
            ch,
            combining: None,
            fg: foreground,
            bold: false,
            italic: false,
            underline: false,
            strikeout: false,
            wide: false,
            spacer: false,
            ..cell
        };
        let mut changes: Vec<(usize, CellView, bool)> = Vec::new();
        let (to, new_end) = match edit {
            Edit::Insert(ch) => {
                if ch.width() != Some(1) {
                    return false;
                }
                // Typed text takes the look of the input before it, as the shell will draw it.
                let typed = match home {
                    Some(home) if column > home => CellView { ch, combining: None, wide: false, spacer: false, ..row[column - 1] },
                    _ => plain(row[column], ch),
                };
                match end {
                    Some(end) if column <= end && end + 1 < columns && narrow(column, end + 1) => {
                        changes.extend((column + 1..=end).map(|at| (at, row[at - 1], false)));
                        changes.push((column, typed, true));
                        (column + 1, Some(end + 1))
                    }
                    None if at_end(column) && column + 1 < columns && narrow(column, column + 1) => {
                        changes.push((column, typed, true));
                        (column + 1, None)
                    }
                    _ => return false,
                }
            }
            Edit::Erase => {
                match home {
                    // The shell only rings the bell.
                    Some(home) if column == home => return true,
                    Some(home) if column > home => {}
                    _ => return false,
                }
                match end {
                    Some(end) if column <= end && narrow(column - 1, end) => {
                        changes.extend((column - 1..end - 1).map(|at| (at, row[at + 1], at == column - 1)));
                        changes.push((end - 1, plain(row[end - 1], ' '), end == column));
                        (column - 1, Some(end - 1))
                    }
                    None if at_end(column) && narrow(column - 1, column) => {
                        changes.push((column - 1, plain(row[column - 1], ' '), true));
                        (column - 1, None)
                    }
                    _ => return false,
                }
            }
            Edit::Left => match home {
                Some(home) if column > home && narrow(column - 1, column) => (column - 1, end),
                Some(home) if column == home => (column, end),
                _ => return false,
            },
            Edit::Right => match end {
                Some(end) if column < end && narrow(column, column + 1) => (column + 1, Some(end)),
                Some(end) if column == end && blank(column) => (column, Some(end)),
                _ => return false,
            },
        };
        let predict = &mut self.predict;
        if predict.path.is_empty() {
            predict.line = line;
        }
        predict.epoch += 1;
        let (epoch, group) = (predict.epoch, predict.group);
        let mut changed = to != column;
        for (at, cell, hard) in changes {
            if let Some(guess) = predict.guesses.iter_mut().find(|guess| guess.column == at) {
                if norm(guess.cell.ch) != norm(cell.ch) {
                    guess.before.push(norm(guess.cell.ch));
                    guess.epoch = epoch;
                    guess.group = group;
                    guess.hard = hard;
                    changed = true;
                }
                guess.cell = cell;
            } else if norm(row[at].ch) != norm(cell.ch) {
                predict.guesses.push(Guess { column: at, cell, before: vec![norm(row[at].ch)], epoch, group, hard });
                changed = true;
            }
        }
        if changed {
            if predict.path.is_empty() {
                predict.path.push((epoch - 1, column, 0));
            }
            predict.path.push((epoch, to, group));
            predict.stamps.push_back((epoch, Instant::now()));
            predict.stale.push(line);
        }
        predict.end = new_end;
        true
    }

    /// Holds the guesses against what the server drew (mosh's cull): a guess drawn as guessed
    /// confirms its group and goes; a contradicted one drops its group if that was tentative,
    /// and everything if it was already drawn.
    fn check(&mut self) {
        self.predict.waiting = false;
        self.reconcile();
    }

    /// When a reply to a key sent at `sent` is overdue: RFC 6298's retransmission timeout, which
    /// never drops below a second however steady the link (a margin of four variations alone
    /// shrinks to nothing and passes a slightly late echo for silence). Before that, a screen
    /// back where guessing started is the server not having caught up.
    fn reply_due(&self, sent: Instant) -> Option<Instant> {
        self.predict.srtt?;
        Some(sent + self.predict.timeout())
    }

    /// When the screen may be taken as the server's answer to the outstanding typed keys (when
    /// the oldest would otherwise be given up), and to the key that was not guessed.
    fn replies_due(&self) -> (Option<Instant>, Option<Instant>) {
        let typed = self.predict.stamps.front().and_then(|&(_, at)| self.reply_due(at));
        let unguessed = self.predict.barrier.and_then(|(_, sent)| self.reply_due(sent));
        (typed, unguessed)
    }

    fn reconcile(&mut self) {
        self.hold_anchor();
        let now = Instant::now();
        let (typed_due, unguessed_due) = self.replies_due();
        let (typed_due, unguessed_due) = (typed_due.is_some_and(|due| now >= due), unguessed_due.is_some_and(|due| now >= due));
        let cursor = self.vt.cursor().and_then(|cursor| Some((self.cursor_line()?, cursor.column)));
        let moved = cursor != self.predict.last_cursor;
        self.predict.last_cursor = cursor;
        if self.predict.path.is_empty() {
            // Output that no outstanding guess explains (a sudo or ssh prompt after keys typed
            // ahead): mosh learns this from its acknowledgements; here keys from now on wait for
            // the server to echo one.
            if moved {
                self.predict.become_tentative();
            }
            return;
        }
        let grid: Vec<char> = self.vt.grid_chars(self.predict.line as i32).into_iter().map(norm).collect();
        let found = |column: usize| grid.get(column).copied().unwrap_or(' ');
        let predict = &mut self.predict;
        // A blank, a mask, or a character the cell showed before proves nothing (mosh's
        // CorrectNoCredit).
        let proves = |guess: &Guess| {
            let ch = norm(guess.cell.ch);
            ch != ' ' && ch != MASK && !guess.before.contains(&ch)
        };
        let all_shown = predict.guesses.iter().all(|guess| found(guess.column) == norm(guess.cell.ch) && proves(guess));
        // The newest keystroke the server has visibly handled, the newest group and keystroke it
        // drew as guessed, and where that text starts.
        let mut handled = None;
        let mut credit = None;
        let mut echoed = None;
        let mut echo_column = None;
        for guess in &predict.guesses {
            if found(guess.column) == norm(guess.cell.ch) && proves(guess) {
                handled = handled.max(Some(guess.epoch));
                credit = credit.max(Some(guess.group));
                echoed = echoed.max(Some(guess.epoch));
                echo_column = Some(echo_column.map_or(guess.column, |column: usize| column.min(guess.column)));
            }
        }
        // The newest keystroke before a key that was not guessed, which may have rewritten its input.
        let rewritable = predict.barrier.map(|(epoch, _)| epoch);
        // The oldest group the server contradicted.
        let mut wrong: Option<u64> = None;
        let mut contradicts = |group: u64| wrong = Some(wrong.map_or(group, |wrong| wrong.min(group)));
        match cursor {
            Some((line, column)) if line == predict.line => {
                let &(last, last_column, _) = predict.path.last().expect("guessing has a path");
                let start = predict.path[0].1;
                // Back where guessing started with every guessed cell blank or as guessed: the
                // keys were typed and erased, or a key that was not guessed erased them.
                let erased = predict.guesses.iter().all(|guess| matches!(found(guess.column), ' ') || found(guess.column) == norm(guess.cell.ch));
                if all_shown && column == last_column {
                    handled = handled.max(Some(last));
                } else if typed_due && column == start && erased && last_column == start {
                    handled = handled.max(Some(predict.epoch));
                } else if let Some((epoch, _)) = predict.barrier.filter(|_| unguessed_due && column == start && erased) {
                    handled = handled.max(Some(epoch));
                } else if let Some(&(epoch, _, _)) = predict.path.iter().find(|&&(_, at, _)| at == column) {
                    handled = handled.max(Some(epoch));
                } else {
                    // Where an unguessed key moved it, the guesses typed after that key are
                    // wrong; with none, the drawn ones are.
                    let confirmed = predict.confirmed.max(credit.unwrap_or(0));
                    contradicts(predict.path.iter().map(|&(_, _, group)| group).filter(|&group| group > confirmed).min().unwrap_or(0));
                }
            }
            Some(_) => contradicts(0),
            // Shells hide the cursor while they redraw.
            None => {}
        }
        let done = |epoch: u64| handled.is_some_and(|handled| epoch <= handled);
        // The oldest group guessed after the key that was not guessed: placed as if it did nothing.
        let after = rewritable.and_then(|barrier| {
            let guessed = predict.guesses.iter().filter(|guess| guess.epoch > barrier).map(|guess| guess.group);
            let moved = predict.path.iter().filter(|&&(epoch, _, _)| epoch > barrier).map(|&(_, _, group)| group);
            guessed.chain(moved).min()
        });
        let mut rewritten = false;
        predict.guesses.retain(|guess| {
            let (shown, ch) = (found(guess.column), norm(guess.cell.ch));
            if shown == ch {
                return !done(guess.epoch);
            }
            if !done(guess.epoch) && (shown == ' ' || guess.before.contains(&shown)) {
                return true;
            }
            // Erased or rewritten by the key that was not guessed (Ctrl+W, then the word retyped):
            // not a wrong guess, whenever the server's answer lands.
            if rewritable.is_some_and(|epoch| guess.epoch <= epoch) {
                rewritten = true;
                return false;
            }
            // Input an edit moved along may sit elsewhere in the shell's redraw; only a typed or
            // erased character tells.
            if guess.hard {
                contradicts(guess.group);
            }
            false
        });
        // That key changed the line, so the keys guessed after it sit where it did nothing: drop
        // them as mosh drops a contradicted tentative group, before an echo can line up with one.
        if rewritten && let Some(group) = after {
            contradicts(group);
        }
        if let Some(handled) = handled {
            if predict.barrier.is_some_and(|(epoch, _)| epoch <= handled) {
                predict.barrier = None;
            }
            predict.path.retain(|&(epoch, _, _)| epoch >= handled);
            while let Some(&(epoch, at)) = predict.stamps.front().filter(|&&(epoch, _)| epoch <= handled) {
                predict.stamps.pop_front();
                if Some(epoch) == echoed {
                    predict.sample(at.elapsed());
                }
            }
        }
        // The closing half of a pair drawn right after its opening half, where the input was taken
        // to end, with no guess for it: an autopair plugin added it to the input, which now ends
        // after it, and keys typed between the halves push it right. A suggestion drawn there
        // (fish, zsh-autosuggestions) is not part of the input and leaves the end alone.
        if predict.home.is_some_and(|(line, _)| line == predict.line)
            && let Some(end) = predict.end
            && end > 0
            && matches!((found(end - 1), found(end)), ('"', '"') | ('\'', '\'') | ('`', '`') | ('(', ')') | ('[', ']') | ('{', '}'))
            && !predict.guesses.iter().any(|guess| guess.column == end)
        {
            predict.end = Some(end + 1);
        }
        if predict.guesses.is_empty() && predict.path.len() <= 1 {
            predict.path.clear();
            predict.barrier = None;
        }
        predict.stale.push(predict.line);
        if let (Some(group), Some(column)) = (credit, echo_column) {
            if predict.anchor.is_none() {
                let column = predict.home.filter(|&(line, _)| line == predict.line).map_or(column, |(_, home)| home);
                let line = predict.line;
                let text = self.prefix(line, column);
                // An empty start would match every line the server writes next.
                if !text.trim().is_empty() {
                    self.predict.anchor = Some((line, column, text));
                }
            }
            if self.predict.anchor.is_some() {
                self.predict.confirmed = self.predict.confirmed.max(group);
            }
        }
        let predict = &mut self.predict;
        match wrong {
            Some(group) if group > predict.confirmed => predict.kill(group),
            Some(_) => predict.withdraw(),
            None => {}
        }
    }
}

struct State {
    vt: Vt,
    metrics: Option<FontMetrics>,
    padding: i32,
    /// Row buffer reused between paints.
    cells: Vec<CellView>,
    /// Where the cursor was painted last, so that line is repainted when it leaves.
    cursor_line: Option<usize>,
    /// Local echo: characters typed on a remote session, drawn before the server echoes them.
    predict: Predict,
    /// Search matches as (grid line, first column, columns), and the current one.
    matches: Vec<(i32, usize, usize)>,
    current: Option<usize>,
    /// The mouse button held, when the program is not the one receiving it.
    selecting: bool,
    /// The button being reported to the program.
    reported: Option<u8>,
    last_click: Option<Click>,
    wheel: f32,
}

struct Link {
    transport: Option<Box<dyn Transport>>,
    /// Bytes for the program that arrived before the transport was attached.
    pending: Vec<u8>,
}

pub struct TerminalSession {
    id: u32,
    clipboard: Box<dyn Clipboard>,
    state: Mutex<State>,
    link: Mutex<Link>,
    invalidator: Invalidator,
}

/// A cell under a pointer position.
struct Hit {
    line: usize,
    column: usize,
    right_half: bool,
}

impl TerminalSession {
    pub fn new(id: u32, invalidator: Invalidator) -> Arc<Self> {
        Self::with_clipboard(id, invalidator, Box::new(HostClipboard { session: id }))
    }

    pub fn with_clipboard(id: u32, invalidator: Invalidator, clipboard: Box<dyn Clipboard>) -> Arc<Self> {
        Arc::new(Self {
            id,
            clipboard,
            state: Mutex::new(State {
                vt: Vt::new(80, 24, with_prefs(|prefs| prefs.map(|prefs| prefs.theme.clone())).unwrap_or_default(), SCROLLBACK),
                metrics: None,
                padding: 0,
                cells: Vec::new(),
                cursor_line: None,
                predict: Predict::new(),
                matches: Vec::new(),
                current: None,
                selecting: false,
                reported: None,
                last_click: None,
                wheel: 0.0,
            }),
            link: Mutex::new(Link { transport: None, pending: Vec::new() }),
            invalidator,
        })
    }

    /// Turns local echo on, for sessions on another machine.
    pub fn set_predictive(&self, enabled: bool) {
        self.state().predict.enabled = enabled;
    }

    /// Connects the transport and sends what the emulator already answered: a transport may
    /// deliver output (ConPTY's cursor query) before this is called.
    pub fn attach(&self, transport: Box<dyn Transport>) {
        let mut link = self.link();
        let pending = std::mem::take(&mut link.pending);
        if !pending.is_empty() {
            self.report(transport.write(&pending));
        }
        link.transport = Some(transport);
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn link(&self) -> MutexGuard<'_, Link> {
        self.link.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn report(&self, result: std::io::Result<()>) {
        if let Err(error) = result {
            events::emit(json!({ "type": "session.error", "session": self.id, "message": error.to_string() }));
        }
    }

    /// Sends bytes to the program.
    fn send(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let mut link = self.link();
        match &link.transport {
            Some(transport) => self.report(transport.write(bytes)),
            None => link.pending.extend_from_slice(bytes),
        }
    }

    fn copy(&self, text: &str) {
        if let Err(error) = self.clipboard.set(text) {
            events::emit(json!({ "type": "session.error", "session": self.id, "message": format!("clipboard: {error}") }));
        }
    }

    fn paste_clipboard(&self) {
        match self.clipboard.get() {
            Ok(Some(text)) => self.text(&text),
            // An empty or non-text clipboard is not an error worth reporting.
            Ok(None) => {}
            Err(error) => events::emit(json!({ "type": "session.error", "session": self.id, "message": format!("clipboard: {error}") })),
        }
    }

    fn hit(state: &State, x: f32, y: f32) -> Option<Hit> {
        let metrics = state.metrics?;
        let (columns, lines) = state.vt.size();
        let column = (x - state.padding as f32) / metrics.cell_w as f32;
        let line = (y - state.padding as f32) / metrics.cell_h as f32;
        Some(Hit {
            line: (line.max(0.0) as usize).min(lines - 1),
            column: (column.max(0.0) as usize).min(columns - 1),
            right_half: column.max(0.0).fract() >= 0.5,
        })
    }

    fn wheel(&self, event: &PointerEvent) {
        let mut state = self.state();
        // Multiplying first keeps a whole notch (100 px) at exactly three lines.
        state.wheel += event.delta_y * WHEEL_LINES_PER_NOTCH / WHEEL_NOTCH_PIXELS;
        let lines = state.wheel.trunc() as i32;
        if lines == 0 {
            return;
        }
        state.wheel -= lines as f32;
        let modes = state.vt.modes();
        let mods = key_mods(event.mods);
        let mut bytes = Vec::new();
        if modes.mouse() && !mods.shift {
            if let Some(hit) = Self::hit(&state, event.x, event.y) {
                let action = if lines < 0 { MouseAction::WheelUp } else { MouseAction::WheelDown };
                for _ in 0..lines.unsigned_abs() {
                    bytes.extend(encode_mouse(action, hit.column, hit.line, mods, modes.sgr_mouse).unwrap_or_default());
                }
            }
        } else if modes.alternate_screen && modes.alternate_scroll {
            // Full-screen programs without mouse support scroll with the cursor keys.
            let key = if lines < 0 { "ArrowUp" } else { "ArrowDown" };
            for _ in 0..lines.unsigned_abs() {
                bytes.extend(encode_key(key, KeyMods::default(), modes.application_cursor).unwrap_or_default());
            }
        } else {
            // A wheel turn toward the user (positive delta) shows newer output.
            state.vt.scroll(-lines);
        }
        drop(state);
        self.send(&bytes);
        self.invalidator.invalidate();
    }

    fn press(&self, event: &PointerEvent) {
        let mut state = self.state();
        let Some(hit) = Self::hit(&state, event.x, event.y) else { return };
        let modes = state.vt.modes();
        let mods = key_mods(event.mods);
        let button = event.button.clamp(0, 2) as u8;
        // Ctrl+click opens a link under the pointer, even in programs that take the mouse.
        if mods.ctrl && button == 0 {
            let line = hit.line as i32 - state.vt.display_offset() as i32;
            if let Some(url) = url_at(&state.vt.grid_chars(line), hit.column) {
                drop(state);
                events::emit(json!({ "type": "session.openUrl", "url": url }));
                return;
            }
        }
        if modes.mouse() && !mods.shift {
            state.reported = Some(button);
            let bytes = encode_mouse(MouseAction::Press(button), hit.column, hit.line, mods, modes.sgr_mouse).unwrap_or_default();
            drop(state);
            return self.send(&bytes);
        }
        match button {
            0 => {
                let now = Instant::now();
                let count = match &state.last_click {
                    Some(last) if now.duration_since(last.at) < MULTI_CLICK && (last.line, last.column) == (hit.line, hit.column) => last.count % 3 + 1,
                    _ => 1,
                };
                state.last_click = Some(Click { at: now, line: hit.line, column: hit.column, count });
                let kind = match count {
                    1 => SelectionKind::Simple,
                    2 => SelectionKind::Word,
                    _ => SelectionKind::Line,
                };
                state.vt.select(kind, hit.line, hit.column, hit.right_half);
                state.selecting = true;
                drop(state);
                self.invalidator.invalidate();
            }
            // Middle and right buttons paste, as terminals on every platform do.
            _ => {
                drop(state);
                self.paste_clipboard();
            }
        }
    }

    fn motion(&self, event: &PointerEvent) {
        let mut state = self.state();
        let Some(hit) = Self::hit(&state, event.x, event.y) else { return };
        let modes = state.vt.modes();
        if state.selecting {
            state.vt.select_to(hit.line, hit.column, hit.right_half);
            drop(state);
            return self.invalidator.invalidate();
        }
        let wanted = match state.reported {
            Some(_) => modes.mouse_drag || modes.mouse_motion,
            None => modes.mouse_motion,
        };
        if wanted {
            let action = MouseAction::Motion(state.reported);
            let bytes = encode_mouse(action, hit.column, hit.line, key_mods(event.mods), modes.sgr_mouse).unwrap_or_default();
            drop(state);
            self.send(&bytes);
        }
    }

    fn release(&self, event: &PointerEvent) {
        let mut state = self.state();
        state.selecting = false;
        let Some(button) = state.reported.take() else { return };
        let Some(hit) = Self::hit(&state, event.x, event.y) else { return };
        let modes = state.vt.modes();
        let bytes = encode_mouse(MouseAction::Release(button), hit.column, hit.line, key_mods(event.mods), modes.sgr_mouse).unwrap_or_default();
        drop(state);
        self.send(&bytes);
    }
}

impl Sink for TerminalSession {
    fn data(&self, bytes: &[u8]) {
        let events = {
            let mut state = self.state();
            let events = state.vt.feed(bytes);
            state.check();
            events
        };
        for event in events {
            match event {
                VtEvent::Reply(reply) => self.send(&reply),
                VtEvent::Title(title) => events::emit(json!({ "type": "session.title", "session": self.id, "title": title })),
                VtEvent::ResetTitle => events::emit(json!({ "type": "session.title", "session": self.id, "title": "" })),
                VtEvent::Bell => events::emit(json!({ "type": "session.bell", "session": self.id })),
                VtEvent::Clipboard(text) => self.copy(&text),
            }
        }
        self.invalidator.invalidate();
    }

    fn closed(&self, reason: Option<String>) {
        events::emit(json!({ "type": "session.closed", "session": self.id, "reason": reason }));
    }

    fn status(&self, status: &str) {
        events::emit(json!({ "type": "session.status", "session": self.id, "status": status }));
    }

    fn notice(&self, kind: &str, detail: &str) {
        events::emit(json!({ "type": "session.notice", "session": self.id, "kind": kind, "detail": detail }));
    }
}

impl Session for TerminalSession {
    fn select(&self, action: Select) -> Option<SelectionView> {
        let mut state = self.state();
        match action {
            Select::Word(x, y) => {
                let hit = Self::hit(&state, x, y)?;
                state.vt.select(SelectionKind::Word, hit.line, hit.column, hit.right_half);
                state.selecting = true;
            }
            Select::Range(from, to) => {
                let (Some(a), Some(b)) = (Self::hit(&state, from.0, from.1), Self::hit(&state, to.0, to.1)) else { return None };
                state.vt.select_range((a.line, a.column), (b.line, b.column));
            }
            Select::All => state.vt.select_all(),
            Select::Clear => state.vt.clear_selection(),
            Select::Get => {}
        }
        let view = (|| {
            let text = state.vt.selection_text()?;
            let metrics = state.metrics?;
            let ((first_line, first_column), (last_line, last_column)) = state.vt.selection_bounds()?;
            let (w, h, padding) = (metrics.cell_w as f32, metrics.cell_h as f32, state.padding as f32);
            Some(SelectionView {
                text,
                start: (padding + first_column as f32 * w, padding + first_line as f32 * h),
                end: (padding + (last_column + 1) as f32 * w, padding + (last_line + 1) as f32 * h),
                cell: (w, h),
            })
        })();
        drop(state);
        self.invalidator.invalidate();
        view
    }

    fn scene(self: Arc<Self>) -> Arc<dyn Scene> {
        self
    }

    fn key(&self, event: &KeyEvent<'_>) {
        if !event.down || event.mods & MOD_META != 0 {
            return;
        }
        let mods = key_mods(event.mods);
        let mut state = self.state();
        // A key press ends a run of clicks: the next click starts counting again.
        state.last_click = None;
        let modes = state.vt.modes();
        let selection = state.vt.selection_text();
        // Copy: Ctrl+Shift+C always, plain Ctrl+C while something is selected.
        if mods.ctrl && !mods.alt && event.key.eq_ignore_ascii_case("c") && (mods.shift || selection.is_some()) {
            state.vt.clear_selection();
            drop(state);
            if let Some(text) = selection {
                self.copy(&text);
            }
            return self.invalidator.invalidate();
        }
        if (mods.ctrl && mods.shift && event.key.eq_ignore_ascii_case("v")) || (mods.shift && !mods.ctrl && event.key == "Insert") {
            drop(state);
            return self.paste_clipboard();
        }
        if mods.shift && !mods.ctrl && !modes.alternate_screen && matches!(event.key, "PageUp" | "PageDown") {
            let page = state.vt.size().1.saturating_sub(1).max(1) as i32;
            state.vt.scroll(if event.key == "PageUp" { page } else { -page });
            drop(state);
            return self.invalidator.invalidate();
        }
        let Some(bytes) = encode_key(event.key, mods, modes.application_cursor) else { return };
        // Typing returns to the live screen and drops the selection.
        state.vt.scroll_to_bottom();
        state.vt.clear_selection();
        state.predict_key(event.key, mods, modes.alternate_screen);
        drop(state);
        self.send(&bytes);
        self.invalidator.invalidate();
    }

    fn text(&self, text: &str) {
        let mut state = self.state();
        let bracketed = state.vt.modes().bracketed_paste;
        state.vt.scroll_to_bottom();
        let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
        state.predict_text(&normalized);
        drop(state);
        if bracketed {
            // The end marker inside pasted text would let it escape the paste.
            let body = normalized.replace("\x1b[201~", "");
            self.send(format!("\x1b[200~{body}\x1b[201~").as_bytes());
        } else {
            self.send(normalized.as_bytes());
        }
        self.invalidator.invalidate();
    }

    fn pointer(&self, event: &PointerEvent) {
        match event.phase {
            PointerPhase::Wheel => self.wheel(event),
            PointerPhase::Down => self.press(event),
            PointerPhase::Move => self.motion(event),
            PointerPhase::Up => self.release(event),
        }
    }

    fn screen(&self) -> Vec<String> {
        let state = self.state();
        (0..state.vt.size().1).map(|line| state.vt.row_text(line)).collect()
    }

    fn search(&self, query: &str) -> usize {
        let mut state = self.state();
        let needle: Vec<char> = query.to_lowercase().chars().collect();
        let mut found = Vec::new();
        if !needle.is_empty() {
            let (_, lines) = state.vt.size();
            for line in -(state.vt.history() as i32)..lines as i32 {
                let chars: Vec<char> = state.vt.grid_chars(line).iter().map(|ch| ch.to_lowercase().next().unwrap_or(*ch)).collect();
                let mut column = 0;
                while column + needle.len() <= chars.len() {
                    if chars[column..column + needle.len()] == needle[..] {
                        found.push((line, column, needle.len()));
                        column += needle.len();
                    } else {
                        column += 1;
                    }
                }
            }
        }
        let count = found.len();
        state.current = count.checked_sub(1);
        state.matches = found;
        if let Some(&(line, _, _)) = state.current.and_then(|index| state.matches.get(index)) {
            state.vt.reveal(line);
        }
        state.vt.mark_dirty();
        drop(state);
        self.invalidator.invalidate();
        count
    }

    fn search_step(&self, backwards: bool) {
        let mut state = self.state();
        let count = state.matches.len();
        if count == 0 {
            return;
        }
        let index = match (state.current, backwards) {
            (Some(index), true) => (index + count - 1) % count,
            (Some(index), false) => (index + 1) % count,
            (None, _) => count - 1,
        };
        state.current = Some(index);
        let line = state.matches[index].0;
        state.vt.reveal(line);
        state.vt.mark_dirty();
        drop(state);
        self.invalidator.invalidate();
    }

    fn search_clear(&self) {
        let mut state = self.state();
        state.matches.clear();
        state.current = None;
        state.vt.mark_dirty();
        drop(state);
        self.invalidator.invalidate();
    }

    fn close(&self) {
        if let Some(transport) = self.link().transport.take() {
            transport.close();
        }
    }
}

impl Scene for TerminalSession {
    fn layout(&self, width: u32, height: u32, scale: f32, fonts: &mut Fonts) {
        // Whole device pixels: hinting snaps stems to the pixel grid only at integral sizes, and a
        // fractional size (13 px at 125% is 16.25) leaves every stem smeared across two pixels.
        let metrics = fonts.metrics((font_size() * scale).round());
        let padding = (with_prefs(|prefs| prefs.map_or(PADDING, |prefs| prefs.padding)) * scale).round() as i32;
        let columns = ((width as i32 - 2 * padding) / metrics.cell_w as i32).max(1) as usize;
        let lines = ((height as i32 - 2 * padding) / metrics.cell_h as i32).max(1) as usize;
        {
            let mut state = self.state();
            state.metrics = Some(metrics);
            state.padding = padding;
            if let Some(theme) = with_prefs(|prefs| prefs.map(|prefs| prefs.theme.clone())) && state.vt.theme() != theme {
                state.vt.set_theme(theme);
            }
            // A hidden tab lays out at a sliver of a size. Shrinking the shell to a few cells
            // and back made ConPTY and the remote shell rewrap and repaint the screen at the
            // wrong places (cut prompts, text in the middle, the cursor off its prompt), so
            // such sizes are ignored, and so is a layout that changes nothing.
            if columns < 10 || lines < 3 || state.vt.size() == (columns, lines) {
                return;
            }
            state.vt.resize(columns, lines, metrics.cell_w as u16, metrics.cell_h as u16);
            // The shell rewraps and redraws its line at the new width.
            state.predict.lose_line();
        }
        if let Some(transport) = &self.link().transport {
            self.report(transport.resize(columns as u16, lines as u16, width.min(u16::MAX as u32) as u16, height.min(u16::MAX as u32) as u16));
        }
        events::emit(json!({ "type": "session.size", "session": self.id, "columns": columns, "lines": lines }));
    }

    fn paint(&self, canvas: &mut Canvas, fonts: &mut Fonts, full: bool) -> Option<Rect> {
        let mut state = self.state();
        let metrics = state.metrics?;
        let theme = state.vt.theme();
        let (_, line_count) = state.vt.size();
        // Once a reply is due, the screen as it stands tells whether keys were typed and erased.
        if !state.predict.path.is_empty() {
            state.reconcile();
        }
        // A server that stays silent past the timeout is not echoing: stop guessing.
        let timeout = state.predict.timeout();
        let (typed_due, unguessed_due) = state.replies_due();
        if let Some(&(_, typed)) = state.predict.stamps.front() {
            let deadline = typed + timeout;
            let now = Instant::now();
            if now >= deadline {
                state.predict.expire();
            } else {
                if now >= typed + GLITCH && state.predict.glitch < GLITCH_REPAIR_COUNT {
                    state.predict.glitch = GLITCH_REPAIR_COUNT;
                }
                // On a fast link guesses appear once one is outstanding for the glitch time.
                let shown = state.predict.slow || state.predict.glitch > 0;
                let wake = if shown { deadline } else { (typed + GLITCH).min(deadline) };
                let wake = [typed_due, unguessed_due].into_iter().flatten().filter(|&due| due > now).fold(wake, Instant::min);
                let line = state.predict.line;
                state.predict.stale.push(line);
                if state.predict.armed.is_none_or(|armed| armed <= now || wake < armed) {
                    // Nothing else may repaint a silent session, so a timer does.
                    state.predict.armed = Some(wake);
                    let invalidator = self.invalidator.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(wake.saturating_duration_since(Instant::now()));
                        invalidator.invalidate();
                    });
                }
            }
        }
        let offset = state.vt.display_offset();
        let guessed = state.predict.cursor().map(|(line, column)| (line + offset, column));
        let cursor = state.vt.cursor().map(|mut cursor| {
            if cursor.shape == CursorShape::Block && let Some(shape) = with_prefs(|prefs| prefs.and_then(|prefs| prefs.cursor)) {
                cursor.shape = shape;
            }
            if let Some((line, column)) = guessed {
                cursor.line = line;
                cursor.column = column;
            }
            cursor
        });
        // Always taken, so the grid starts counting changes again from this frame.
        let damage = state.vt.take_damage();
        let everything = full || damage == Damage::Full;
        let mut lines: Vec<usize> = match (everything, damage) {
            (false, Damage::Lines(changed)) => changed.iter().map(|line| line.line).collect(),
            _ => (0..line_count).collect(),
        };
        if everything {
            // Also covers the margin around the grid.
            canvas.fill_rect(canvas.bounds(), rgb(theme.background));
        }
        // The line the cursor left and the one it is on now.
        for line in [state.cursor_line, cursor.map(|cursor| cursor.line)].into_iter().flatten() {
            if line < line_count && !lines.contains(&line) {
                lines.push(line);
            }
        }
        state.cursor_line = cursor.map(|cursor| cursor.line);
        for line in std::mem::take(&mut state.predict.stale) {
            // Guesses sit on grid lines; the view may be scrolled into history.
            let line = line + offset;
            if line < line_count && !lines.contains(&line) {
                lines.push(line);
            }
        }
        let mut cells = std::mem::take(&mut state.cells);
        let mut dirty = Rect::default();
        for &line in &lines {
            state.painted_row(line, &mut cells);
            if !state.matches.is_empty() {
                let grid_line = line as i32 - state.vt.display_offset() as i32;
                for (index, &(match_line, start, length)) in state.matches.iter().enumerate() {
                    if match_line == grid_line {
                        let tint = if state.current == Some(index) { theme.cursor } else { theme.selection };
                        for cell in cells.iter_mut().skip(start).take(length) {
                            cell.bg = tint;
                            if state.current == Some(index) {
                                cell.fg = theme.background;
                            }
                        }
                    }
                }
            }
            let on_line = cursor.filter(|cursor| cursor.line == line);
            dirty = dirty.union(paint_line(canvas, fonts, &metrics, &theme, state.padding, line, &cells, on_line));
        }
        state.cells = cells;
        if everything {
            Some(canvas.bounds())
        } else if dirty.is_empty() {
            None
        } else {
            Some(dirty)
        }
    }
}

fn glyph_style(cell: &CellView) -> GlyphStyle {
    GlyphStyle { bold: cell.bold, italic: cell.italic }
}

fn drawable(cell: &CellView) -> bool {
    !cell.spacer && cell.ch != ' ' && cell.ch != '\0'
}

/// Paints one grid line across the full canvas width and returns the strip it covered.
/// The http(s) URL that covers `column` in a row of characters, if any.
fn url_at(chars: &[char], column: usize) -> Option<String> {
    let text: String = chars.iter().map(|&ch| if ch == '\0' { ' ' } else { ch }).collect();
    let is_url_char = |ch: char| !ch.is_whitespace() && !matches!(ch, '"' | '\'' | '<' | '>' | '`' | '|');
    for scheme in ["https://", "http://"] {
        let mut from = 0;
        while let Some(offset) = text[from..].find(scheme) {
            let start = from + offset;
            let end = text[start..].char_indices().find(|&(_, ch)| !is_url_char(ch)).map_or(text.len(), |(index, _)| start + index);
            let url = text[start..end].trim_end_matches(['.', ',', ')', ']', ';', ':']);
            let (first, last) = (text[..start].chars().count(), text[..start].chars().count() + url.chars().count());
            if (first..last).contains(&column) {
                return Some(url.to_owned());
            }
            from = end.max(start + 1);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn paint_line(
    canvas: &mut Canvas,
    fonts: &mut Fonts,
    metrics: &FontMetrics,
    theme: &Theme,
    padding: i32,
    line: usize,
    cells: &[CellView],
    cursor: Option<CursorView>,
) -> Rect {
    let (cell_w, cell_h) = (metrics.cell_w as i32, metrics.cell_h as i32);
    let y = padding + line as i32 * cell_h;
    let strip = Rect::new(0, y, canvas.width() as i32, cell_h);
    canvas.fill_rect(strip, rgb(theme.background));

    // Backgrounds, one rectangle per run of equal colour.
    let mut column = 0;
    while column < cells.len() {
        let background = cells[column].bg;
        let start = column;
        while column < cells.len() && cells[column].bg == background {
            column += 1;
        }
        if background != theme.background {
            canvas.fill_rect(Rect::new(padding + start as i32 * cell_w, y, (column - start) as i32 * cell_w, cell_h), rgb(background));
        }
    }

    for (column, cell) in cells.iter().enumerate() {
        if cell.spacer {
            continue;
        }
        let x = padding + column as i32 * cell_w;
        let area = Rect::new(x, y, if cell.wide { cell_w * 2 } else { cell_w }, cell_h);
        let color = rgb(cell.fg);
        if drawable(cell) {
            fonts.draw(canvas, cell.ch, glyph_style(cell), metrics, x, y, color, area);
            if let Some(mark) = cell.combining {
                fonts.draw(canvas, mark, glyph_style(cell), metrics, x, y, color, area);
            }
        }
        if cell.underline {
            canvas.fill_rect(Rect::new(x, y + metrics.underline_y, area.w, metrics.stroke), color);
        }
        if cell.strikeout {
            canvas.fill_rect(Rect::new(x, y + metrics.strikeout_y, area.w, metrics.stroke), color);
        }
    }

    if let Some(cursor) = cursor
        && let Some(cell) = cells.get(cursor.column)
    {
        let x = padding + cursor.column as i32 * cell_w;
        let area = Rect::new(x, y, if cell.wide { cell_w * 2 } else { cell_w }, cell_h);
        let color = rgb(theme.cursor);
        let thickness = (metrics.stroke * 2).max(2);
        match cursor.shape {
            CursorShape::Block => {
                canvas.fill_rect(area, color);
                if drawable(cell) {
                    fonts.draw(canvas, cell.ch, glyph_style(cell), metrics, x, y, rgb(theme.background), area);
                }
            }
            CursorShape::Beam => canvas.fill_rect(Rect::new(x, y, thickness, cell_h), color),
            CursorShape::Underline => canvas.fill_rect(Rect::new(x, y + cell_h - thickness, area.w, thickness), color),
            CursorShape::HollowBlock => {
                let edge = metrics.stroke.max(1);
                canvas.fill_rect(Rect::new(x, y, area.w, edge), color);
                canvas.fill_rect(Rect::new(x, y + cell_h - edge, area.w, edge), color);
                canvas.fill_rect(Rect::new(x, y, edge, cell_h), color);
                canvas.fill_rect(Rect::new(x + area.w - edge, y, edge, cell_h), color);
            }
        }
    }
    strip
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface::Surface;

    #[derive(Clone, Default)]
    struct Recorder {
        written: Arc<Mutex<Vec<u8>>>,
        size: Arc<Mutex<Option<(u16, u16)>>>,
    }

    impl Recorder {
        /// What was sent to the program since the last call.
        fn take(&self) -> String {
            String::from_utf8(std::mem::take(&mut *self.written.lock().unwrap())).unwrap()
        }
    }

    impl Transport for Recorder {
        fn write(&self, bytes: &[u8]) -> std::io::Result<()> {
            self.written.lock().unwrap().extend_from_slice(bytes);
            Ok(())
        }

        fn resize(&self, columns: u16, lines: u16, _width: u16, _height: u16) -> std::io::Result<()> {
            *self.size.lock().unwrap() = Some((columns, lines));
            Ok(())
        }

        fn close(&self) {}
    }

    #[derive(Clone, Default)]
    struct FakeClipboard(Arc<Mutex<Option<String>>>);

    impl Clipboard for FakeClipboard {
        fn set(&self, text: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(text.to_owned());
            Ok(())
        }

        fn get(&self) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
    }

    struct Fixture {
        session: Arc<TerminalSession>,
        program: Recorder,
        clipboard: FakeClipboard,
        /// Keeps the invalidation channel open.
        _surface: Surface,
    }

    const NONE: u32 = 0;

    impl Fixture {
        /// A session in an 800×400 surface, with the transport attached.
        fn new() -> Self {
            let fixture = Self::detached();
            fixture.session.attach(Box::new(fixture.program.clone()));
            fixture.layout(800, 400);
            fixture
        }

        fn detached() -> Self {
            let surface = Surface::new();
            let clipboard = FakeClipboard::default();
            let session = TerminalSession::with_clipboard(1, surface.invalidator.clone(), Box::new(clipboard.clone()));
            Self { session, program: Recorder::default(), clipboard, _surface: surface }
        }

        fn layout(&self, width: u32, height: u32) {
            Scene::layout(&*self.session, width, height, 1.0, &mut Fonts::new(None));
        }

        fn predictive() -> Self {
            let fixture = Self::new();
            fixture.session.set_predictive(true);
            fixture
        }

        /// Output from the server, which answers keys a 200 ms round trip after they were typed.
        fn feed(&self, bytes: &[u8]) {
            self.feed_after(bytes, Duration::from_millis(200));
        }

        /// Moves the outstanding keys `by` into the past, as if that time had passed.
        fn pass(&self, by: Duration) {
            let mut state = self.session.state();
            for stamp in &mut state.predict.stamps {
                stamp.1 = stamp.1.checked_sub(by).unwrap_or(stamp.1);
            }
            if let Some((_, sent)) = &mut state.predict.barrier {
                *sent = sent.checked_sub(by).unwrap_or(*sent);
            }
        }

        /// Output arriving `lag` after the outstanding keys were typed.
        fn feed_after(&self, bytes: &[u8], lag: Duration) {
            self.pass(lag);
            self.session.data(bytes);
        }

        /// A frame painted once `by` has passed since the outstanding keys were typed.
        fn paint_after(&self, by: Duration) {
            self.pass(by);
            let mut canvas = Canvas::new(800, 400);
            Scene::paint(&*self.session, &mut canvas, &mut Fonts::new(None), true);
        }

        /// Line `line` as painted, without the blanks after it.
        fn drawn(&self, line: usize) -> String {
            let mut cells = Vec::new();
            self.session.state().painted_row(line, &mut cells);
            cells.iter().map(|cell| norm(cell.ch)).collect::<String>().trim_end().to_owned()
        }

        /// The column the cursor is painted at.
        fn cursor(&self) -> Option<usize> {
            let state = self.session.state();
            state.predict.cursor().map(|(_, column)| column).or_else(|| state.vt.cursor().map(|cursor| cursor.column))
        }

        fn key(&self, key: &str, mods: u32) {
            self.session.key(&KeyEvent { down: true, key, mods });
        }

        /// A point inside the left or right half of a cell, in surface pixels.
        fn at(&self, column: usize, line: usize, right_half: bool) -> (f32, f32) {
            let (metrics, padding) = {
                let state = self.session.state();
                (state.metrics.unwrap(), state.padding)
            };
            let x = padding as f32 + (column as f32 + if right_half { 0.75 } else { 0.25 }) * metrics.cell_w as f32;
            let y = padding as f32 + (line as f32 + 0.5) * metrics.cell_h as f32;
            (x, y)
        }

        fn pointer(&self, phase: PointerPhase, (x, y): (f32, f32), button: i32, mods: u32) {
            self.session.pointer(&PointerEvent { phase, x, y, button, delta_y: 0.0, mods });
        }

        fn click(&self, column: usize, line: usize, button: i32, mods: u32) {
            self.pointer(PointerPhase::Down, self.at(column, line, false), button, mods);
            self.pointer(PointerPhase::Up, self.at(column, line, false), button, mods);
        }

        /// A wheel turn over the cell at column 2, line 1.
        fn wheel(&self, delta_y: f32) {
            let (x, y) = self.at(2, 1, false);
            self.session.pointer(&PointerEvent { phase: PointerPhase::Wheel, x, y, button: -1, delta_y, mods: NONE });
        }
    }

    #[test]
    fn answers_given_before_the_transport_exists_are_sent_once_it_is_attached() {
        // ConPTY asks for the cursor position before it runs anything.
        let fixture = Fixture::detached();
        fixture.feed(b"\x1b[6n");
        assert_eq!(fixture.program.take(), "");
        fixture.session.attach(Box::new(fixture.program.clone()));
        assert_eq!(fixture.program.take(), "\x1b[1;1R");
    }

    #[test]
    fn keys_follow_the_modes_the_program_set() {
        let fixture = Fixture::new();
        fixture.key("a", NONE);
        fixture.key("ArrowUp", NONE);
        assert_eq!(fixture.program.take(), "a\x1b[A");
        fixture.feed(b"\x1b[?1h");
        fixture.key("ArrowUp", NONE);
        assert_eq!(fixture.program.take(), "\x1bOA");
        fixture.session.key(&KeyEvent { down: false, key: "a", mods: NONE });
        fixture.key("a", MOD_META);
        fixture.key("Shift", MOD_SHIFT);
        assert_eq!(fixture.program.take(), "", "releases, meta chords and bare modifiers send nothing");
    }

    #[test]
    fn pasted_text_is_bracketed_on_request_and_cannot_end_the_paste_itself() {
        let fixture = Fixture::new();
        fixture.session.text("a\r\nb\nc");
        assert_eq!(fixture.program.take(), "a\rb\rc");
        fixture.feed(b"\x1b[?2004h");
        fixture.session.text("x\x1b[201~y");
        assert_eq!(fixture.program.take(), "\x1b[200~xy\x1b[201~");
    }

    #[test]
    fn search_counts_matches_and_links_are_found_under_the_pointer() {
        let fixture = Fixture::new();
        fixture.session.data(b"foo bar FOO see https://example.com/a?b=1.\r\n");
        assert_eq!(fixture.session.search("foo"), 2);
        fixture.session.search_step(false);
        fixture.session.search_clear();
        assert_eq!(fixture.session.state().matches.len(), 0);
        let chars: Vec<char> = "see https://example.com/a?b=1. ok".chars().collect();
        assert_eq!(url_at(&chars, 10).as_deref(), Some("https://example.com/a?b=1"));
        assert_eq!(url_at(&chars, 1), None);
    }

    #[test]
    fn local_echo_shows_only_once_the_server_has_echoed_and_never_at_a_password_prompt() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        assert_eq!(fixture.drawn(0), "$", "the server has not shown that it echoes yet");
        fixture.feed(b"a");
        fixture.key("b", 0);
        fixture.key("c", 0);
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ abc", Some(5)));
        fixture.key("Enter", 0);
        fixture.feed(b"bc\r\nPassword: ");
        fixture.key("x", 0);
        assert_eq!(fixture.drawn(1), "Password:");
    }

    #[test]
    fn editing_inside_the_line_shows_at_once_and_the_shells_redraw_confirms_it() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("e", 0);
        fixture.feed(b"e");
        for key in ["c", "h", "o"] {
            fixture.key(key, 0);
        }
        fixture.feed(b"cho");
        fixture.key("ArrowLeft", 0);
        fixture.key("ArrowLeft", 0);
        assert_eq!(fixture.cursor(), Some(4));
        fixture.key("X", 0);
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ ecXho", Some(5)));
        // What readline sends: the cursor moves, then the rest of the line redrawn.
        fixture.feed(b"\x08\x08Xho\x08\x08");
        fixture.key("Backspace", 0);
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ echo", Some(4)));
        fixture.feed(b"\x08ho \x08\x08\x08");
        fixture.key("ArrowRight", 0);
        assert_eq!(fixture.cursor(), Some(5));
        fixture.feed(b"\x1b[C");
        fixture.key("s", 0);
        assert_eq!(fixture.drawn(0), "$ echso", "every guess was confirmed, so the trust stays");
    }

    #[test]
    fn edits_move_the_input_but_never_the_right_prompt_after_it() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ \x1b[31G[main]\x1b[3G");
        fixture.key("l", 0);
        fixture.feed(b"l");
        fixture.key("s", 0);
        fixture.key("ArrowLeft", 0);
        fixture.key("X", 0);
        let line = fixture.drawn(0);
        assert!(line.starts_with("$ lXs ") && line.find("[main]") == Some(30), "{line}");
    }

    #[test]
    fn extra_backspaces_at_the_start_of_the_input_leave_the_prompt_alone() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        for _ in 0..3 {
            fixture.key("Backspace", 0);
        }
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$", Some(2)));
    }

    #[test]
    fn at_a_new_prompt_the_first_key_waits_for_its_echo_and_the_rest_show_at_once() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("s", 0);
        fixture.feed(b"s");
        fixture.key("l", 0);
        fixture.key("c", MOD_CTRL);
        fixture.feed(b"l^C\r\n$ ");
        fixture.key("p", 0);
        assert_eq!(fixture.drawn(1), "$", "the new line may be a password prompt");
        fixture.feed(b"p");
        fixture.key("w", 0);
        assert_eq!(fixture.drawn(1), "$ pw");
    }

    #[test]
    fn a_key_whose_effect_is_unknown_keeps_what_is_drawn_and_the_keys_after_it_show_once_one_echoes() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("c", 0);
        fixture.feed(b"c");
        for key in ["d", " ", "D", "o", "c"] {
            fixture.key(key, 0);
        }
        fixture.key("Tab", 0);
        assert_eq!(fixture.drawn(0), "$ cd Doc");
        fixture.feed(b"d Documents/");
        fixture.key("x", 0);
        assert_eq!(fixture.drawn(0), "$ cd Documents/");
        fixture.feed(b"x");
        fixture.key("y", 0);
        assert_eq!(fixture.drawn(0), "$ cd Documents/xy");
    }

    #[test]
    fn output_no_key_explains_ends_the_trust_before_a_password_prompt_on_the_same_line() {
        let fixture = Fixture::predictive();
        fixture.feed(b"make\r\n");
        // Typed ahead while make runs, echoed by the terminal driver.
        fixture.key("c", 0);
        fixture.feed(b"c");
        fixture.key("d", 0);
        fixture.feed(b"d");
        fixture.feed(b"[sudo] password for u: ");
        fixture.key("h", 0);
        assert_eq!(fixture.drawn(1), "cd[sudo] password for u:");
    }

    #[test]
    fn a_masked_password_key_does_not_vouch_for_the_next_ones() {
        let fixture = Fixture::predictive();
        fixture.feed(b"Password: ");
        fixture.key("*", 0);
        fixture.feed(b"*");
        fixture.key("b", 0);
        assert_eq!(fixture.drawn(0), "Password: *");
    }

    #[test]
    fn a_character_typed_and_erased_in_one_burst_does_not_cost_the_trust() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        fixture.key("x", 0);
        fixture.key("Backspace", 0);
        fixture.feed(b"x\x08 \x08");
        fixture.paint_after(Duration::from_secs(10));
        fixture.key("y", 0);
        assert_eq!(fixture.drawn(0), "$ ay");
    }

    #[test]
    fn a_word_typed_and_erased_by_an_unguessed_key_in_one_burst_leaves_the_screen() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        for key in ["f", "o", "o"] {
            fixture.key(key, 0);
        }
        fixture.key("w", MOD_CTRL);
        fixture.feed(b"foo\x08\x08\x08   \x08\x08\x08");
        // Settled once a reply to Ctrl+W is overdue: the one-second retransmission timeout.
        fixture.paint_after(Duration::from_millis(900));
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ a", Some(3)));
    }

    #[test]
    fn keys_typed_after_ctrl_w_do_not_delay_settling_the_word_it_erased() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        for key in ["f", "o", "o"] {
            fixture.key(key, 0);
        }
        fixture.key("w", MOD_CTRL);
        fixture.pass(Duration::from_millis(1100));
        for key in ["b", "a", "r"] {
            fixture.key(key, 0);
        }
        fixture.feed_after(b"foo\x08\x08\x08   \x08\x08\x08", Duration::ZERO);
        assert_eq!(fixture.drawn(0), "$ a");
    }

    #[test]
    fn an_echo_late_by_ordinary_jitter_does_not_pass_for_keys_typed_and_erased() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("a", 0);
        fixture.key("ArrowLeft", 0);
        // 550 ms: past a round trip and one variation (300 ms), short of four (600 ms).
        fixture.paint_after(Duration::from_millis(550));
        assert!(fixture.drawn(0).starts_with("$ xa"), "{}", fixture.drawn(0));
    }

    #[test]
    fn on_a_steady_link_an_echo_a_little_late_does_not_pass_for_keys_typed_and_erased() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        // Echoes at a steady 200 ms wear the round-trip variation down to almost nothing.
        for _ in 0..17 {
            fixture.key("x", 0);
            fixture.feed(b"x");
        }
        fixture.key("a", 0);
        fixture.key("ArrowLeft", 0);
        fixture.paint_after(Duration::from_millis(215));
        assert!(fixture.drawn(0).ends_with('a'), "{}", fixture.drawn(0));
    }

    #[test]
    fn a_redraw_before_a_reply_is_due_keeps_keys_typed_before_moving_left() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("a", 0);
        fixture.key("ArrowLeft", 0);
        // A right-prompt clock redrawn 50 ms later, long before a's echo can arrive.
        fixture.feed_after(b"\x1b7\x1b[41G12:00:01\x1b8", Duration::from_millis(50));
        assert!(fixture.drawn(0).starts_with("$ xa"), "{}", fixture.drawn(0));
    }

    #[test]
    fn a_redraw_before_a_reply_to_tab_is_due_keeps_the_keys_typed_before_it() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("b", 0);
        fixture.key("Tab", 0);
        fixture.feed_after(b"\x1b7\x1b[41G12:00:01\x1b8", Duration::from_millis(120));
        assert!(fixture.drawn(0).starts_with("$ xb"), "{}", fixture.drawn(0));
    }

    #[test]
    fn a_word_erased_by_an_unguessed_key_is_not_counted_as_a_wrong_guess() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        for key in ["f", "o", "o"] {
            fixture.key(key, 0);
        }
        fixture.key("w", MOD_CTRL);
        fixture.feed(b"foo\x08\x08\x08   \x08\x08\x08");
        fixture.paint_after(Duration::from_millis(900));
        // Ctrl+W starts a new group, as in mosh: the next key waits for one echo, then the rest show.
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("y", 0);
        assert_eq!(fixture.drawn(0), "$ axy");
    }

    #[test]
    fn a_cursor_restoring_redraw_long_after_tab_keeps_the_keys_in_flight() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("l", 0);
        fixture.key("s", 0);
        fixture.key("Tab", 0);
        fixture.feed(b"ls");
        fixture.feed(b"\x07");
        fixture.key(" ", 0);
        fixture.feed(b" ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        fixture.key("b", 0);
        fixture.key("c", 0);
        // A right-prompt clock redrawn while b and c are on their way.
        fixture.feed(b"\x1b7\x1b[41G12:00:01\x1b8");
        assert!(fixture.drawn(0).starts_with("$ ls abc"), "{}", fixture.drawn(0));
    }

    #[test]
    fn keys_typed_after_ctrl_w_are_never_drawn_where_the_erased_word_was() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        fixture.key(" ", 0);
        fixture.feed(b" ");
        fixture.key("l", 0);
        fixture.key("w", MOD_CTRL);
        for key in ["s", "s", "h"] {
            fixture.key(key, 0);
        }
        // l echoed and erased, then the first s; the second s arrives next.
        fixture.feed(b"l\x08 \x08s");
        fixture.feed(b"s");
        assert_eq!(fixture.drawn(0), "$ a ss");
    }

    #[test]
    fn after_ctrl_l_at_an_empty_prompt_editing_keys_are_still_guessed() {
        let fixture = Fixture::predictive();
        fixture.feed(b"out\r\nout\r\n$ ");
        fixture.key("l", MOD_CTRL);
        fixture.feed(b"\x1b[H\x1b[2J$ ");
        fixture.key("e", 0);
        fixture.feed(b"e");
        fixture.key("c", 0);
        fixture.feed(b"c");
        fixture.key("ArrowLeft", 0);
        fixture.key("X", 0);
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ eXc", Some(4)));
    }

    #[test]
    fn keys_typed_right_after_ctrl_l_do_not_cost_the_line_its_editing_keys() {
        let fixture = Fixture::predictive();
        fixture.feed(b"out\r\nout\r\n$ ");
        fixture.key("l", MOD_CTRL);
        // Typed before the redraw arrives.
        fixture.key("e", 0);
        fixture.key("c", 0);
        fixture.feed(b"\x1b[H\x1b[2J$ ec");
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("ArrowLeft", 0);
        fixture.key("ArrowLeft", 0);
        fixture.key("X", 0);
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ eXcx", Some(4)));
    }

    #[test]
    fn a_redraw_ahead_of_the_echoes_of_keys_typed_after_ctrl_l_does_not_cut_the_input_short() {
        let fixture = Fixture::predictive();
        fixture.feed(b"out\r\nout\r\n$ ");
        fixture.key("l", MOD_CTRL);
        fixture.key("s", 0);
        // The redraw arrives before the echo of the s typed ahead.
        fixture.feed(b"\x1b[H\x1b[2J$ ");
        fixture.key("s", 0);
        fixture.feed(b"ss");
        fixture.key("ArrowLeft", 0);
        fixture.key("X", 0);
        fixture.feed(b"\x08Xs\x08");
        fixture.key("ArrowLeft", 0);
        fixture.key("Y", 0);
        let line = fixture.drawn(0);
        assert!(line == "$ sXs" || line == "$ sYXs", "the shell has `$ sYXs`; drawn {line}");
    }

    #[test]
    fn a_wide_character_typed_after_ctrl_l_does_not_cut_the_input_short() {
        let fixture = Fixture::predictive();
        fixture.feed(b"out\r\nout\r\n$ ");
        fixture.key("l", MOD_CTRL);
        fixture.key("あ", 0);
        fixture.key("b", 0);
        // The redraw arrives with only the wide character echoed.
        fixture.feed("\x1b[H\x1b[2J$ あ".as_bytes());
        fixture.key("b", 0);
        fixture.feed(b"bb");
        fixture.key("ArrowLeft", 0);
        fixture.key("X", 0);
        fixture.feed(b"\x08Xb\x08");
        fixture.key("ArrowLeft", 0);
        fixture.key("Y", 0);
        let line = fixture.drawn(0);
        assert!(line == "$ あ bXb" || line == "$ あ bYXb", "the shell has `$ あbYXb`; drawn {line}");
    }

    #[test]
    fn a_closing_quote_an_autopair_plugin_adds_is_not_left_out_of_the_input() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("e", 0);
        fixture.feed(b"e");
        fixture.key("\"", 0);
        // zsh-autopair draws both quotes and steps back between them.
        fixture.feed(b"\"\"\x08");
        fixture.key("a", 0);
        fixture.feed(b"a\"\x08");
        fixture.key("ArrowLeft", 0);
        fixture.key("X", 0);
        let line = fixture.drawn(0);
        assert!(line == "$ e\"a\"" || line == "$ e\"Xa\"", "the shell has `$ e\"Xa\"`; drawn {line}");
    }

    #[test]
    fn typing_between_the_halves_an_autopair_plugin_drew_shows_at_once() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("e", 0);
        fixture.feed(b"e");
        fixture.key("\"", 0);
        fixture.feed(b"\"\"\x08");
        fixture.key("a", 0);
        fixture.key("b", 0);
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ e\"ab\"", Some(6)));
    }

    #[test]
    fn typing_over_a_suggestion_still_shows_at_once() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("e", 0);
        fixture.feed(b"e");
        fixture.key("g", 0);
        // fish echoes g and draws a grey suggestion after it, then steps back.
        fixture.feed(b"g\x1b[90mit status\x1b[0m\x1b[9D");
        fixture.key("i", 0);
        fixture.key("t", 0);
        assert_eq!(fixture.cursor(), Some(6));
    }

    #[test]
    fn a_space_inside_a_recalled_command_is_not_taken_for_its_end() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("ArrowUp", 0);
        fixture.feed(b"git commit");
        fixture.key("!", 0);
        fixture.feed(b"!");
        for _ in 0..8 {
            fixture.key("ArrowLeft", 0);
        }
        fixture.key("X", 0);
        assert_eq!(fixture.drawn(0), "$ git commit!", "bash shifts `commit` right; overwriting the space would draw gitXcommit");
    }

    #[test]
    fn a_link_slower_than_the_first_timeout_still_gets_measured() {
        let mut predict = Predict::new();
        predict.expire();
        // RFC 6298 §5.5: the timeout doubles when it expires.
        assert_eq!(predict.timeout(), Duration::from_secs(2));
        predict.sample(Duration::from_millis(1500));
        assert_eq!(predict.timeout(), Duration::from_millis(4500));
    }

    #[test]
    fn guesses_are_drawn_from_the_round_trips_mosh_draws_them_at() {
        // mosh holds 30 ms (on) and 20 ms (off) against half the smoothed round trip.
        let mut predict = Predict::new();
        predict.confirmed = predict.group;
        predict.sample(Duration::from_millis(50));
        assert!(predict.shows(predict.group), "50 ms is within the hysteresis band: still drawn");
        let mut predict = Predict::new();
        predict.confirmed = predict.group;
        predict.sample(Duration::from_millis(40));
        assert!(!predict.shows(predict.group), "40 ms is at mosh's low mark");
    }

    #[test]
    fn on_a_fast_link_guesses_are_not_drawn() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        // Echoed at once: the round trip is under mosh's 20 ms mark.
        fixture.session.data(b"a");
        fixture.key("b", 0);
        assert_eq!(fixture.drawn(0), "$ a");
    }

    #[test]
    fn trust_ends_when_the_server_moves_on_to_another_prompt_without_enter() {
        let fixture = Fixture::predictive();
        let last = fixture.session.state().vt.size().1 - 1;
        fixture.feed("\r\n".repeat(last).as_bytes());
        fixture.feed(b"$ ");
        fixture.key("m", 0);
        fixture.feed(b"m");
        // Typed ahead while a command ran; it then asks for a password on the same screen row.
        fixture.feed(b"\r\nu@host's password: ");
        fixture.key("x", 0);
        assert_eq!(fixture.drawn(last), "u@host's password:");
    }

    #[test]
    fn keys_echoed_before_any_prompt_do_not_vouch_for_a_password_prompt_that_follows() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ make\r\n");
        // Typed ahead at the start of an output line, echoed by the terminal driver.
        fixture.key("m", 0);
        fixture.feed(b"m");
        fixture.feed(b"\r\nu@host's password: ");
        fixture.key("x", 0);
        assert_eq!(fixture.drawn(2), "u@host's password:");
    }

    #[test]
    fn a_word_erased_by_a_key_that_is_not_guessed_leaves_the_screen_when_the_server_answers() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("f", 0);
        fixture.feed(b"f");
        fixture.key("o", 0);
        fixture.key("o", 0);
        fixture.key("w", MOD_CTRL);
        assert_eq!(fixture.drawn(0), "$ foo");
        fixture.feed(b"\x08   \x08\x08\x08");
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$", Some(2)));
    }

    #[test]
    fn the_echo_of_earlier_keys_does_not_end_the_wait_for_a_key_that_was_not_guessed() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("c", 0);
        fixture.feed(b"c");
        for key in ["d", " ", "D", "o", "c"] {
            fixture.key(key, 0);
        }
        fixture.key("Tab", 0);
        fixture.feed(b"d");
        fixture.key("x", 0);
        assert_eq!(fixture.drawn(0), "$ cd Doc", "x is not guessed at the column the server's cursor lags at");
    }

    #[test]
    fn after_ctrl_u_on_an_empty_input_editing_keys_still_show_at_once() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        fixture.key("Backspace", 0);
        fixture.feed(b"\x08 \x08");
        fixture.key("u", MOD_CTRL);
        fixture.key("l", 0);
        fixture.feed(b"l");
        fixture.key("Backspace", 0);
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$", Some(2)));
    }

    #[test]
    fn keys_typed_during_a_slow_command_are_not_taken_for_the_next_prompt() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("l", 0);
        fixture.feed(b"l");
        fixture.key("Enter", 0);
        fixture.feed(b"\r\n");
        fixture.key("c", 0);
        fixture.key("d", 0);
        fixture.feed(b"cd\r$ cd");
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("ArrowLeft", 0);
        fixture.key("ArrowLeft", 0);
        fixture.key("z", 0);
        assert_eq!(fixture.drawn(1), "$ cdx", "z goes at column 3 in the shell, not after the keys typed ahead");
    }

    #[test]
    fn keys_typed_before_the_next_prompt_is_drawn_are_not_taken_for_the_prompt() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("l", 0);
        fixture.feed(b"l");
        fixture.key("Enter", 0);
        fixture.key("c", 0);
        fixture.key("d", 0);
        fixture.feed(b"\r\n$ cd");
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("ArrowLeft", 0);
        fixture.key("ArrowLeft", 0);
        fixture.key("z", 0);
        assert_eq!(fixture.drawn(1), "$ cdx", "z goes at column 3 in the shell, not after the keys typed ahead");
    }

    #[test]
    fn a_character_typed_and_erased_does_not_come_back_while_the_echo_catches_up() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("x", 0);
        fixture.feed(b"x");
        fixture.key("a", 0);
        fixture.key("b", 0);
        fixture.key("Backspace", 0);
        fixture.feed(b"a");
        assert_eq!(fixture.drawn(0), "$ xa");
        fixture.feed(b"b");
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ xa", Some(4)));
    }

    #[test]
    fn altgr_characters_show_at_once() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        fixture.key("@", MOD_CTRL | MOD_ALT);
        assert_eq!(fixture.drawn(0), "$ a@");
    }

    #[test]
    fn after_escape_keys_are_not_shown_until_the_shell_echoes_again() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        fixture.key("Escape", 0);
        fixture.feed(b"\x08");
        fixture.key("x", 0);
        assert_eq!(fixture.drawn(0), "$ a", "in vi command mode x deletes instead of typing");
    }

    #[test]
    fn shrinking_the_window_while_editing_inside_a_long_line_does_not_crash() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        for _ in 0..60 {
            fixture.key("a", 0);
            fixture.feed(b"a");
        }
        for _ in 0..55 {
            fixture.key("ArrowLeft", 0);
        }
        fixture.feed(b"\x1b[55D");
        fixture.layout(250, 400);
        fixture.key("Backspace", 0);
        fixture.key("ArrowRight", 0);
        fixture.key("x", 0);
    }

    #[test]
    fn pasted_text_shows_at_once() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("l", 0);
        fixture.feed(b"l");
        fixture.session.text("s -la");
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ ls -la", Some(8)));
    }

    #[test]
    fn a_guess_the_server_contradicts_leaves_the_screen() {
        let fixture = Fixture::predictive();
        fixture.feed(b"$ ");
        fixture.key("a", 0);
        fixture.feed(b"a");
        fixture.key("j", 0);
        fixture.key("j", 0);
        fixture.feed(b"\x1b[2D");
        assert_eq!((fixture.drawn(0).as_str(), fixture.cursor()), ("$ a", Some(1)));
    }

    #[test]
    fn guesses_wait_as_long_as_a_slow_link_needs_before_being_given_up() {
        let mut predict = Predict::default();
        assert_eq!(predict.timeout(), Duration::from_secs(1));
        // RFC 6298 on the first sample R: SRTT = R, RTTVAR = R/2, RTO = SRTT + 4·RTTVAR.
        predict.sample(Duration::from_millis(1500));
        assert_eq!(predict.timeout(), Duration::from_millis(4500));
    }

    #[test]
    fn a_drag_selects_and_ctrl_c_copies_it_instead_of_interrupting() {
        let fixture = Fixture::new();
        fixture.feed(b"hello world");
        fixture.pointer(PointerPhase::Down, fixture.at(0, 0, false), 0, NONE);
        fixture.pointer(PointerPhase::Move, fixture.at(4, 0, true), 0, NONE);
        fixture.pointer(PointerPhase::Up, fixture.at(4, 0, true), 0, NONE);
        fixture.key("c", MOD_CTRL);
        assert_eq!(fixture.clipboard.get().unwrap().as_deref(), Some("hello"));
        assert_eq!(fixture.program.take(), "", "a copy is not sent to the program");
        fixture.key("c", MOD_CTRL);
        assert_eq!(fixture.program.take(), "\x03", "with nothing selected Ctrl+C interrupts");
    }

    #[test]
    fn a_double_click_selects_the_word_and_a_triple_click_the_line() {
        let fixture = Fixture::new();
        fixture.feed(b"hello world");
        fixture.click(7, 0, 0, NONE);
        fixture.click(7, 0, 0, NONE);
        fixture.key("C", MOD_CTRL | MOD_SHIFT);
        assert_eq!(fixture.clipboard.get().unwrap().as_deref(), Some("world"));
        fixture.click(7, 0, 0, NONE);
        fixture.click(7, 0, 0, NONE);
        fixture.click(7, 0, 0, NONE);
        fixture.key("C", MOD_CTRL | MOD_SHIFT);
        assert_eq!(fixture.clipboard.get().unwrap().as_deref(), Some("hello world\n"));
    }

    #[test]
    fn the_paste_shortcuts_and_the_right_button_send_the_clipboard() {
        let fixture = Fixture::new();
        fixture.key("V", MOD_CTRL | MOD_SHIFT);
        assert_eq!(fixture.program.take(), "", "an empty clipboard pastes nothing");
        fixture.clipboard.set("pasted").unwrap();
        fixture.key("V", MOD_CTRL | MOD_SHIFT);
        fixture.key("Insert", MOD_SHIFT);
        fixture.click(3, 3, 2, NONE);
        assert_eq!(fixture.program.take(), "pastedpastedpasted");
    }

    #[test]
    fn the_wheel_scrolls_history_reports_to_mouse_programs_or_moves_the_cursor() {
        let fixture = Fixture::new();
        let lines = fixture.session.screen().len();
        for number in 0..lines * 3 {
            fixture.feed(format!("line {number}\r\n").as_bytes());
        }
        let top = fixture.session.screen()[0].clone();
        fixture.wheel(-100.0);
        let scrolled = fixture.session.screen()[0].clone();
        let number = |line: &str| line.trim_start_matches("line ").parse::<usize>().unwrap();
        assert_eq!(number(&scrolled) + 3, number(&top), "one notch away from the user shows three older lines");
        assert_eq!(fixture.program.take(), "");
        fixture.key("a", NONE);
        assert_eq!(fixture.session.screen()[0], top, "typing returns to the live screen");
        fixture.program.take();

        fixture.feed(b"\x1b[?1000h\x1b[?1006h");
        fixture.wheel(-100.0);
        assert_eq!(fixture.program.take(), "\x1b[<64;3;2M".repeat(3));

        fixture.feed(b"\x1b[?1000l\x1b[?1049h");
        fixture.wheel(100.0);
        assert_eq!(fixture.program.take(), "\x1b[B".repeat(3));
    }

    #[test]
    fn mouse_presses_go_to_programs_that_asked_unless_shift_is_held() {
        let fixture = Fixture::new();
        fixture.feed(b"some text\x1b[?1000h\x1b[?1006h");
        fixture.click(4, 2, 0, NONE);
        assert_eq!(fixture.program.take(), "\x1b[<0;5;3M\x1b[<0;5;3m");
        fixture.pointer(PointerPhase::Down, fixture.at(0, 0, false), 0, MOD_SHIFT);
        fixture.pointer(PointerPhase::Move, fixture.at(3, 0, true), 0, MOD_SHIFT);
        fixture.pointer(PointerPhase::Up, fixture.at(3, 0, true), 0, MOD_SHIFT);
        assert_eq!(fixture.program.take(), "", "shift keeps the mouse for selecting");
        fixture.key("C", MOD_CTRL | MOD_SHIFT);
        assert_eq!(fixture.clipboard.get().unwrap().as_deref(), Some("some"));
    }

    #[test]
    fn a_resize_reaches_the_grid_and_the_program() {
        let fixture = Fixture::new();
        let wide = fixture.program.size.lock().unwrap().expect("the first layout sized the program");
        fixture.layout(400, 200);
        let narrow = fixture.program.size.lock().unwrap().unwrap();
        assert!(narrow.0 < wide.0 && narrow.1 < wide.1, "{wide:?} -> {narrow:?}");
        assert_eq!(fixture.session.screen().len(), narrow.1 as usize);
        assert_eq!(fixture.session.state().vt.size(), (narrow.0 as usize, narrow.1 as usize));
    }

    /// Pixel checks on a painted frame. The font is whatever this machine has, so the test looks
    /// at properties (where ink and fills are) rather than comparing against a stored image.
    #[test]
    fn a_painted_frame_has_backgrounds_ink_and_a_cursor_and_repaints_only_changed_lines() {
        let fixture = Fixture::new();
        let mut fonts = Fonts::new(None);
        let mut canvas = Canvas::new(800, 400);
        let theme = Theme::default();
        let (metrics, padding) = {
            let state = fixture.session.state();
            (state.metrics.unwrap(), state.padding)
        };
        let (cell_w, cell_h) = (metrics.cell_w as i32, metrics.cell_h as i32);
        let pixel = |canvas: &Canvas, x: i32, y: i32| {
            let offset = ((y as u32 * canvas.width() + x as u32) * 4) as usize;
            let bgra = &canvas.pixels()[offset..offset + 3];
            Rgb(bgra[2], bgra[1], bgra[0])
        };
        // Whether any pixel of a cell differs from `ground`.
        let inked = |canvas: &Canvas, column: i32, line: i32, ground: Rgb| {
            let (left, top) = (padding + column * cell_w, padding + line * cell_h);
            (top..top + cell_h).any(|y| (left..left + cell_w).any(|x| pixel(canvas, x, y) != ground))
        };

        // Line 0: "A", a blank, a space on a red background, an underlined blank. Cursor on line 2.
        fixture.feed(b"A \x1b[41m \x1b[0m\x1b[4m \x1b[0m\r\n\r\n");
        let dirty = Scene::paint(&*fixture.session, &mut canvas, &mut fonts, true);
        assert_eq!(dirty, Some(canvas.bounds()), "a full paint covers the canvas");
        let background = rgb(theme.background);
        assert_eq!(pixel(&canvas, 1, 1), background, "the margin is the theme background");
        assert_eq!(pixel(&canvas, 799, 399), background);
        assert!(inked(&canvas, 0, 0, background), "the A left ink in its cell");
        assert!(!inked(&canvas, 1, 0, background), "a blank cell stays empty");
        assert_eq!(pixel(&canvas, padding + 2 * cell_w + 1, padding + 1), rgb(theme.ansi[1]), "SGR 41 fills the cell");
        assert_eq!(
            pixel(&canvas, padding + 3 * cell_w + 1, padding + metrics.underline_y),
            rgb(theme.foreground),
            "an underlined blank still gets its line"
        );
        assert_eq!(pixel(&canvas, padding + 1, padding + 2 * cell_h + 1), rgb(theme.cursor), "the block cursor fills its cell");

        // One more character on the cursor's line: only that strip is repainted.
        fixture.feed(b"x");
        let dirty = Scene::paint(&*fixture.session, &mut canvas, &mut fonts, false).expect("the new character is damage");
        assert_eq!((dirty.y, dirty.h), (padding + 2 * cell_h, cell_h), "{dirty:?}");
        assert!(inked(&canvas, 0, 2, background), "the x is drawn where the cursor was");
        assert_eq!(pixel(&canvas, padding + cell_w + 1, padding + 2 * cell_h + 1), rgb(theme.cursor), "the cursor moved right");
    }

    /// Emulator throughput under a flood, the cost behind `cat` of a large file. A performance
    /// gate in release builds (`bun run check:perf`): below the floor, a fast server could
    /// outrun the terminal. Debug builds only check that it works.
    #[test]
    fn flood() {
        let fixture = Fixture::new();
        let chunk = "the quick brown fox jumps over the lazy dog 0123456789\r\n".repeat(1024).into_bytes();
        let megabytes = if cfg!(debug_assertions) { 4 } else { 100 };
        let started = Instant::now();
        let mut fed = 0;
        while fed < megabytes * 1024 * 1024 {
            fixture.feed(&chunk);
            fed += chunk.len();
        }
        let seconds = started.elapsed().as_secs_f64();
        let rate = megabytes as f64 / seconds;
        println!("fed {megabytes} MB in {seconds:.2} s: {rate:.0} MB/s");
        // Measured at about 80 MB/s on the development machine; the floor leaves room for slower CI.
        if !cfg!(debug_assertions) {
            assert!(rate >= 25.0, "emulator throughput fell to {rate:.1} MB/s");
        }
    }

    /// Render-thread cost per frame on a phone-sized surface while output scrolls: a full paint,
    /// then one line fed and painted per frame (what `tail -f` or a build log costs). Prints only;
    /// run it on a device to split the terminal's share of a slow frame from the UI's.
    #[test]
    fn paint_cost() {
        let (width, height, scale) = (1080u32, 2100u32, 2.625f32);
        let fixture = Fixture::detached();
        fixture.session.attach(Box::new(fixture.program.clone()));
        let mut fonts = Fonts::new(None);
        Scene::layout(&*fixture.session, width, height, scale, &mut fonts);
        let mut canvas = Canvas::new(width, height);
        let line = "\x1b[32mok\x1b[0m the quick brown fox \x1b[1mjumps\x1b[0m over the lazy dog 0123456789\r\n";
        fixture.feed(line.repeat(200).as_bytes());
        let started = Instant::now();
        Scene::paint(&*fixture.session, &mut canvas, &mut fonts, true);
        let first = started.elapsed();
        let rounds = if cfg!(debug_assertions) { 20 } else { 300 };
        let started = Instant::now();
        for _ in 0..rounds {
            Scene::paint(&*fixture.session, &mut canvas, &mut fonts, true);
        }
        let full = started.elapsed() / rounds;
        let mut worst = std::time::Duration::ZERO;
        let started = Instant::now();
        for _ in 0..rounds {
            fixture.feed(line.as_bytes());
            let frame = Instant::now();
            Scene::paint(&*fixture.session, &mut canvas, &mut fonts, false);
            worst = worst.max(frame.elapsed());
        }
        let scroll = started.elapsed() / rounds;
        let started = Instant::now();
        for _ in 0..rounds {
            fixture.feed(b"x");
            Scene::paint(&*fixture.session, &mut canvas, &mut fonts, false);
        }
        let typed = started.elapsed() / rounds;
        println!("{width}x{height}@{scale}: first {first:?}, full {full:?}, scroll {scroll:?} (worst {worst:?}), keystroke {typed:?}");
    }
}
