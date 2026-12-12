//! Box drawing, block elements and Powerline symbols drawn to the exact cell instead of taken from
//! a font. Font glyphs for these stop short of the cell or overhang it, so borders and block art
//! show gaps at every cell edge; fonts without them (Droid Sans Mono; Powerline in the Windows
//! copy of Cascadia Mono) take them from an unrelated fallback face.

use swash::zeno::{Command, Fill, Mask, PathBuilder, Stroke, Style};

/// Whether `ch` is drawn here instead of from a font.
pub fn covers(ch: char) -> bool {
    matches!(ch, '\u{2500}'..='\u{259f}' | '\u{e0a0}'..='\u{e0a3}' | '\u{e0b0}'..='\u{e0b3}')
}

/// The coverage mask of `ch`, `width` × `height` pixels, its light lines `light` pixels thick.
pub fn render(ch: char, width: u32, height: u32, light: i32) -> Vec<u8> {
    let mut cell = Cell { w: width as i32, h: height as i32, light: light.max(1), mask: vec![0; width as usize * height as usize] };
    let code = ch as u32;
    match code {
        0x2504 => cell.dashed(L, false, 3),
        0x2505 => cell.dashed(H, false, 3),
        0x2506 => cell.dashed(L, true, 3),
        0x2507 => cell.dashed(H, true, 3),
        0x2508 => cell.dashed(L, false, 4),
        0x2509 => cell.dashed(H, false, 4),
        0x250a => cell.dashed(L, true, 4),
        0x250b => cell.dashed(H, true, 4),
        0x254c => cell.dashed(L, false, 2),
        0x254d => cell.dashed(H, false, 2),
        0x254e => cell.dashed(L, true, 2),
        0x254f => cell.dashed(H, true, 2),
        0x256d => cell.arc(true, true),
        0x256e => cell.arc(false, true),
        0x256f => cell.arc(false, false),
        0x2570 => cell.arc(true, false),
        0x2571 => cell.diagonal(true),
        0x2572 => cell.diagonal(false),
        0x2573 => {
            cell.diagonal(true);
            cell.diagonal(false);
        }
        0x2500..=0x257f => cell.lines(ARMS[(code - 0x2500) as usize]),
        0x2580..=0x259f => cell.block(code),
        _ => cell.powerline(code),
    }
    cell.mask
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Line {
    No,
    Light,
    Heavy,
    Double,
}

use Line::{Double as D, Heavy as H, Light as L, No as N};

/// The lines of U+2500..U+257F as [up, right, down, left]; the dashes, arcs and diagonals (all
/// `N` here) are drawn on their own.
const ARMS: [[Line; 4]; 128] = [
    [N, L, N, L], [N, H, N, H], [L, N, L, N], [H, N, H, N], // ─ ━ │ ┃
    [N; 4], [N; 4], [N; 4], [N; 4], [N; 4], [N; 4], [N; 4], [N; 4], // ┄ ┅ ┆ ┇ ┈ ┉ ┊ ┋
    [N, L, L, N], [N, H, L, N], [N, L, H, N], [N, H, H, N], // ┌ ┍ ┎ ┏
    [N, N, L, L], [N, N, L, H], [N, N, H, L], [N, N, H, H], // ┐ ┑ ┒ ┓
    [L, L, N, N], [L, H, N, N], [H, L, N, N], [H, H, N, N], // └ ┕ ┖ ┗
    [L, N, N, L], [L, N, N, H], [H, N, N, L], [H, N, N, H], // ┘ ┙ ┚ ┛
    [L, L, L, N], [L, H, L, N], [H, L, L, N], [L, L, H, N], // ├ ┝ ┞ ┟
    [H, L, H, N], [H, H, L, N], [L, H, H, N], [H, H, H, N], // ┠ ┡ ┢ ┣
    [L, N, L, L], [L, N, L, H], [H, N, L, L], [L, N, H, L], // ┤ ┥ ┦ ┧
    [H, N, H, L], [H, N, L, H], [L, N, H, H], [H, N, H, H], // ┨ ┩ ┪ ┫
    [N, L, L, L], [N, L, L, H], [N, H, L, L], [N, H, L, H], // ┬ ┭ ┮ ┯
    [N, L, H, L], [N, L, H, H], [N, H, H, L], [N, H, H, H], // ┰ ┱ ┲ ┳
    [L, L, N, L], [L, L, N, H], [L, H, N, L], [L, H, N, H], // ┴ ┵ ┶ ┷
    [H, L, N, L], [H, L, N, H], [H, H, N, L], [H, H, N, H], // ┸ ┹ ┺ ┻
    [L, L, L, L], [L, L, L, H], [L, H, L, L], [L, H, L, H], // ┼ ┽ ┾ ┿
    [H, L, L, L], [L, L, H, L], [H, L, H, L], [H, L, L, H], // ╀ ╁ ╂ ╃
    [H, H, L, L], [L, L, H, H], [L, H, H, L], [H, H, L, H], // ╄ ╅ ╆ ╇
    [L, H, H, H], [H, L, H, H], [H, H, H, L], [H, H, H, H], // ╈ ╉ ╊ ╋
    [N; 4], [N; 4], [N; 4], [N; 4], // ╌ ╍ ╎ ╏
    [N, D, N, D], [D, N, D, N], [N, D, L, N], [N, L, D, N], // ═ ║ ╒ ╓
    [N, D, D, N], [N, N, L, D], [N, N, D, L], [N, N, D, D], // ╔ ╕ ╖ ╗
    [L, D, N, N], [D, L, N, N], [D, D, N, N], [L, N, N, D], // ╘ ╙ ╚ ╛
    [D, N, N, L], [D, N, N, D], [L, D, L, N], [D, L, D, N], // ╜ ╝ ╞ ╟
    [D, D, D, N], [L, N, L, D], [D, N, D, L], [D, N, D, D], // ╠ ╡ ╢ ╣
    [N, D, L, D], [N, L, D, L], [N, D, D, D], [L, D, N, D], // ╤ ╥ ╦ ╧
    [D, L, N, L], [D, D, N, D], [L, D, L, D], [D, L, D, L], // ╨ ╩ ╪ ╫
    [D, D, D, D], [N; 4], [N; 4], [N; 4], // ╬ ╭ ╮ ╯
    [N; 4], [N; 4], [N; 4], [N; 4], // ╰ ╱ ╲ ╳
    [N, N, N, L], [L, N, N, N], [N, L, N, N], [N, N, L, N], // ╴ ╵ ╶ ╷
    [N, N, N, H], [H, N, N, N], [N, H, N, N], [N, N, H, N], // ╸ ╹ ╺ ╻
    [N, H, N, L], [L, N, H, N], [N, L, N, H], [H, N, L, N], // ╼ ╽ ╾ ╿
];

/// The pixel span of a stroke `thickness` thick centred in `size`. Every cell centres the same
/// way, so a line continues into the next cell at exactly the same pixels.
fn centred(size: i32, thickness: i32) -> (i32, i32) {
    let start = ((size - thickness) / 2).max(0);
    (start, start + thickness)
}

/// The spans across a line of `kind` in `size`: two for a double line, one light apart.
fn spans(kind: Line, size: i32, light: i32) -> Vec<(i32, i32)> {
    match kind {
        N => Vec::new(),
        L => vec![centred(size, light)],
        H => vec![centred(size, light * 2)],
        D => {
            let (start, _) = centred(size, light * 3);
            vec![(start, start + light), (start + light * 2, start + light * 3)]
        }
    }
}

/// The up and down arms of `arms` in a `w` × `h` cell, as [x0, y0, x1, y1]. The left and right
/// arms decide where each stroke stops: over the crossing line so corners close, at the near line
/// of a double line it meets, at its far line on the outside of a double corner.
fn vertical_arms(w: i32, h: i32, light: i32, [up, right, down, left]: [Line; 4], rects: &mut Vec<[i32; 4]>) {
    let (lefts, rights) = (spans(left, h, light), spans(right, h, light));
    let across: Vec<(i32, i32)> = lefts.iter().chain(&rights).copied().collect();
    let crossing_double = (left == D || right == D) && left != N && right != N;
    for (arm, opposite, is_up) in [(up, down, true), (down, up, false)] {
        // An up arm runs from the top to the bottom edge of what it reaches, a down arm from
        // the top edge of it to the bottom.
        let edge = |span: (i32, i32)| if is_up { span.1 } else { span.0 };
        let farthest = |spans: &[(i32, i32)]| spans.iter().map(|&span| edge(span)).reduce(|a, b| if is_up { a.max(b) } else { a.min(b) });
        let nearest = |spans: &[(i32, i32)]| if is_up { spans.first() } else { spans.last() }.map(|&span| edge(span));
        for (index, &(x0, x1)) in spans(arm, w, light).iter().enumerate() {
            let stop = if arm == D {
                let (side, side_spans) = if index == 0 { (left, &lefts[..]) } else { (right, &rights[..]) };
                if side != N {
                    nearest(side_spans)
                } else if opposite == D {
                    Some(edge(centred(h, light)))
                } else {
                    farthest(&across[..])
                }
            } else if crossing_double && opposite == N {
                nearest(if left == D { &lefts[..] } else { &rights[..] })
            } else {
                farthest(&across[..])
            };
            let stop = stop.unwrap_or_else(|| edge(centred(h, x1 - x0)));
            rects.push(if is_up { [x0, 0, x1, stop] } else { [x0, stop, x1, h] });
        }
    }
}

struct Cell {
    w: i32,
    h: i32,
    light: i32,
    mask: Vec<u8>,
}

impl Cell {
    fn fill(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, coverage: u8) {
        let (x0, x1) = (x0.clamp(0, self.w), x1.clamp(0, self.w));
        for y in y0.max(0)..y1.min(self.h) {
            let row = (y * self.w) as usize;
            self.mask[row + x0 as usize..row + x1.max(x0) as usize].fill(coverage);
        }
    }

    /// Adds an antialiased path, clipped to the cell.
    fn path(&mut self, path: &[Command], style: Style<'_>) {
        let (coverage, _) = Mask::new(path).size(self.w as u32, self.h as u32).style(style).render();
        for (pixel, coverage) in self.mask.iter_mut().zip(coverage) {
            *pixel = (*pixel).max(coverage);
        }
    }

    fn stroke(&mut self, path: &[Command]) {
        self.path(path, Style::Stroke(Stroke::new(self.light as f32)));
    }

    fn lines(&mut self, arms: [Line; 4]) {
        let [up, right, down, left] = arms;
        let mut rects = Vec::new();
        vertical_arms(self.w, self.h, self.light, arms, &mut rects);
        // The left and right arms are the up and down arms of the cell turned on its side.
        let mut turned = Vec::new();
        vertical_arms(self.h, self.w, self.light, [left, down, right, up], &mut turned);
        rects.extend(turned.into_iter().map(|[y0, x0, y1, x1]| [x0, y0, x1, y1]));
        for [x0, y0, x1, y1] in rects {
            self.fill(x0, y0, x1, y1, 255);
        }
    }

    /// `count` dashes along the line of `kind`, the gaps split across the cell edges so the
    /// spacing stays even from cell to cell.
    fn dashed(&mut self, kind: Line, vertical: bool, count: i32) {
        let (length, across) = if vertical { (self.h, self.w) } else { (self.w, self.h) };
        let (a0, a1) = spans(kind, across, self.light)[0];
        let gap = ((length as f32 / (3 * count) as f32).round() as i32).max(1);
        for index in 0..count {
            let (start, end) = (index * length / count + gap / 2, (index + 1) * length / count - (gap - gap / 2));
            if vertical {
                self.fill(a0, start, a1, end, 255);
            } else {
                self.fill(start, a0, end, a1, 255);
            }
        }
    }

    /// A rounded corner joining the light lines towards the right or left and down or up edge.
    fn arc(&mut self, right: bool, down: bool) {
        // A quarter circle as a cubic Bézier: the control points sit this far along the tangents.
        const KAPPA: f32 = 0.552_284_8;
        let (x0, x1) = centred(self.w, self.light);
        let (y0, y1) = centred(self.h, self.light);
        let (cx, cy) = ((x0 + x1) as f32 / 2.0, (y0 + y1) as f32 / 2.0);
        let (w, h) = (self.w as f32, self.h as f32);
        // At least a pixel of straight line at each edge, so the corner meets its neighbours as
        // exactly as a straight line does.
        let r = (cx.min(w - cx).min(cy).min(h - cy) - 1.0).max(0.5);
        let (sx, sy) = (if right { 1.0 } else { -1.0 }, if down { 1.0 } else { -1.0 });
        let mut path = Vec::new();
        path.move_to((if right { w + 1.0 } else { -1.0 }, cy))
            .line_to((cx + sx * r, cy))
            .curve_to((cx + sx * r * (1.0 - KAPPA), cy), (cx, cy + sy * r * (1.0 - KAPPA)), (cx, cy + sy * r))
            .line_to((cx, if down { h + 1.0 } else { -1.0 }));
        self.stroke(&path);
    }

    /// A corner-to-corner line, running on past the corners so diagonal neighbours join.
    fn diagonal(&mut self, rising: bool) {
        let (w, h) = (self.w as f32, self.h as f32);
        let mut path = Vec::new();
        if rising {
            path.move_to((w * 1.5, -h * 0.5)).line_to((-w * 0.5, h * 1.5));
        } else {
            path.move_to((-w * 0.5, -h * 0.5)).line_to((w * 1.5, h * 1.5));
        }
        self.stroke(&path);
    }

    /// Block elements: halves, eighths, quadrants and shades.
    fn block(&mut self, code: u32) {
        let (w, h) = (self.w, self.h);
        let x = |eighths: i32| (w * eighths + 4) / 8;
        let y = |eighths: i32| (h * eighths + 4) / 8;
        match code {
            0x2580 => self.fill(0, 0, w, y(4), 255),
            0x2581..=0x2588 => self.fill(0, y(8 - (code - 0x2580) as i32), w, h, 255),
            0x2589..=0x258f => self.fill(0, 0, x(8 - (code - 0x2588) as i32), h, 255),
            0x2590 => self.fill(x(4), 0, w, h, 255),
            0x2591 => self.fill(0, 0, w, h, 64),
            0x2592 => self.fill(0, 0, w, h, 128),
            0x2593 => self.fill(0, 0, w, h, 192),
            0x2594 => self.fill(0, 0, w, y(1).max(1), 255),
            0x2595 => self.fill(x(7).min(w - 1), 0, w, h, 255),
            _ => {
                const UPPER_LEFT: u8 = 1;
                const UPPER_RIGHT: u8 = 2;
                const LOWER_LEFT: u8 = 4;
                const LOWER_RIGHT: u8 = 8;
                let quadrants = [
                    LOWER_LEFT,
                    LOWER_RIGHT,
                    UPPER_LEFT,
                    UPPER_LEFT | LOWER_LEFT | LOWER_RIGHT,
                    UPPER_LEFT | LOWER_RIGHT,
                    UPPER_LEFT | UPPER_RIGHT | LOWER_LEFT,
                    UPPER_LEFT | UPPER_RIGHT | LOWER_RIGHT,
                    UPPER_RIGHT,
                    UPPER_RIGHT | LOWER_LEFT,
                    UPPER_RIGHT | LOWER_LEFT | LOWER_RIGHT,
                ][(code - 0x2596) as usize];
                let (mx, my) = (x(4), y(4));
                for (bit, [x0, y0, x1, y1]) in [(UPPER_LEFT, [0, 0, mx, my]), (UPPER_RIGHT, [mx, 0, w, my]), (LOWER_LEFT, [0, my, mx, h]), (LOWER_RIGHT, [mx, my, w, h])] {
                    if quadrants & bit != 0 {
                        self.fill(x0, y0, x1, y1, 255);
                    }
                }
            }
        }
    }

    /// The Powerline separators (U+E0B0..U+E0B3) across the full cell, and its branch, line
    /// number, padlock and column number symbols (U+E0A0..U+E0A3).
    fn powerline(&mut self, code: u32) {
        let (w, h) = (self.w as f32, self.h as f32);
        let at = |fx: f32, fy: f32| (fx * w, fy * h);
        let mut path = Vec::new();
        match code {
            0xe0b0 => {
                path.move_to((0.0, 0.0)).line_to((w, h / 2.0)).line_to((0.0, h)).close();
                self.path(&path, Style::Fill(Fill::NonZero));
            }
            0xe0b2 => {
                path.move_to((w, 0.0)).line_to((0.0, h / 2.0)).line_to((w, h)).close();
                self.path(&path, Style::Fill(Fill::NonZero));
            }
            0xe0b1 => {
                path.move_to((0.0, 0.0)).line_to((w, h / 2.0)).line_to((0.0, h));
                self.stroke(&path);
            }
            0xe0b3 => {
                path.move_to((w, 0.0)).line_to((0.0, h / 2.0)).line_to((w, h));
                self.stroke(&path);
            }
            0xe0a0 => {
                path.move_to(at(0.3, 0.12)).line_to(at(0.3, 0.88));
                path.move_to(at(0.3, 0.72)).curve_to(at(0.3, 0.5), at(0.72, 0.5), at(0.72, 0.3)).line_to(at(0.72, 0.12));
                self.stroke(&path);
            }
            0xe0a1 | 0xe0a3 => {
                if code == 0xe0a1 {
                    path.move_to(at(0.18, 0.1)).line_to(at(0.18, 0.45)).line_to(at(0.5, 0.45));
                } else {
                    path.move_to(at(0.5, 0.1)).line_to(at(0.18, 0.1)).line_to(at(0.18, 0.45)).line_to(at(0.5, 0.45));
                }
                path.move_to(at(0.5, 0.9)).line_to(at(0.5, 0.55)).line_to(at(0.82, 0.9)).line_to(at(0.82, 0.55));
                self.stroke(&path);
            }
            0xe0a2 => {
                path.move_to(at(0.32, 0.48)).line_to(at(0.32, 0.32)).curve_to(at(0.32, 0.12), at(0.68, 0.12), at(0.68, 0.32)).line_to(at(0.68, 0.48));
                self.stroke(&path);
                let mut body = Vec::new();
                body.add_rect(at(0.15, 0.46), 0.7 * w, 0.4 * h);
                self.path(&body, Style::Fill(Fill::NonZero));
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Cell sizes of the default fonts at 100%, 125% and Android's 2.625 scale.
    const CELLS: [(u32, u32, i32); 3] = [(8, 16, 1), (10, 20, 1), (20, 44, 2)];

    fn column(mask: &[u8], w: u32, x: u32) -> Vec<u8> {
        mask.iter().skip(x as usize).step_by(w as usize).copied().collect()
    }

    fn row(mask: &[u8], w: u32, y: u32) -> Vec<u8> {
        mask[(y * w) as usize..((y + 1) * w) as usize].to_vec()
    }

    /// What a line of each kind leaves on the edge it crosses: a straight line's own pixels.
    fn edge_of(kind: Line, w: u32, h: u32, light: i32, vertical: bool) -> Vec<u8> {
        let straight = match (kind, vertical) {
            (L, true) => '│',
            (H, true) => '┃',
            (D, true) => '║',
            (L, false) => '─',
            (H, false) => '━',
            (D, false) => '═',
            (N, true) => return vec![0; w as usize],
            (N, false) => return vec![0; h as usize],
        };
        let mask = render(straight, w, h, light);
        if vertical { row(&mask, w, 0) } else { column(&mask, w, 0) }
    }

    #[test]
    fn every_box_line_meets_its_neighbour_cell_exactly() {
        for (w, h, light) in CELLS {
            for code in 0x2500..=0x257f {
                let arms = ARMS[code - 0x2500];
                let ch = char::from_u32(code as u32).unwrap();
                if arms == [N; 4] {
                    continue;
                }
                let mask = render(ch, w, h, light);
                let [up, right, down, left] = arms;
                let edges = [
                    (up, row(&mask, w, 0), true),
                    (down, row(&mask, w, h - 1), true),
                    (left, column(&mask, w, 0), false),
                    (right, column(&mask, w, w - 1), false),
                ];
                for (index, (kind, edge, vertical)) in edges.into_iter().enumerate() {
                    let expected = edge_of(kind, w, h, light, vertical);
                    assert_eq!(edge, expected, "{ch} edge {index} at {w}x{h}");
                    assert!(kind == N || edge.contains(&255), "{ch} edge {index} at {w}x{h} is drawn");
                }
            }
        }
    }

    #[test]
    fn straight_lines_run_unbroken_through_the_cell() {
        for (w, h, light) in CELLS {
            for ch in ['│', '┃', '║', '┼', '╋', '╫', '╪'] {
                let mask = render(ch, w, h, light);
                assert!((0..w).any(|x| column(&mask, w, x).iter().all(|&c| c == 255)), "{ch} at {w}x{h} has a full-height stroke");
            }
            for ch in ['─', '━', '═', '┼', '╋', '╫', '╪'] {
                let mask = render(ch, w, h, light);
                assert!((0..h).any(|y| row(&mask, w, y).iter().all(|&c| c == 255)), "{ch} at {w}x{h} has a full-width stroke");
            }
        }
    }

    #[test]
    fn rounded_corners_and_dashes_sit_on_the_straight_lines() {
        for (w, h, light) in CELLS {
            let horizontal = edge_of(L, w, h, light, false);
            let vertical = edge_of(L, w, h, light, true);
            for (ch, right, down) in [('╭', true, true), ('╮', false, true), ('╯', false, false), ('╰', true, false)] {
                let mask = render(ch, w, h, light);
                let side = column(&mask, w, if right { w - 1 } else { 0 });
                let end = row(&mask, w, if down { h - 1 } else { 0 });
                assert_eq!((side, end), (horizontal.clone(), vertical.clone()), "{ch} at {w}x{h}");
            }
            for ch in ['┄', '┈', '╌'] {
                let mask = render(ch, w, h, light);
                let line = (0..h).find(|&y| horizontal[y as usize] == 255).unwrap();
                let dashes = row(&mask, w, line);
                assert!(dashes.contains(&255) && dashes.contains(&0), "{ch} at {w}x{h} is dashed on the line's row");
                assert!((0..h).filter(|&y| y != line && horizontal[y as usize] == 0).all(|y| row(&mask, w, y).iter().all(|&c| c == 0)));
            }
        }
    }

    #[test]
    fn block_elements_tile_the_cell() {
        for (w, h, light) in CELLS {
            let full = render('█', w, h, light);
            assert!(full.iter().all(|&c| c == 255));
            let union = |a: char, b: char| {
                let (a, b) = (render(a, w, h, light), render(b, w, h, light));
                assert!(a.iter().zip(&b).all(|(&a, &b)| a == 0 || b == 0), "halves overlap at {w}x{h}");
                a.iter().zip(&b).map(|(&a, &b)| a | b).collect::<Vec<u8>>()
            };
            assert_eq!(union('▀', '▄'), full);
            assert_eq!(union('▌', '▐'), full);
            assert_eq!(union('▚', '▞'), full);
            let mut previous = 0;
            for code in 0x2581..=0x2588 {
                let mask = render(char::from_u32(code).unwrap(), w, h, light);
                let rows = (0..h).filter(|&y| row(&mask, w, y).iter().all(|&c| c == 255)).count();
                assert!(rows > previous && row(&mask, w, h - 1).iter().all(|&c| c == 255), "U+{code:04X} at {w}x{h}");
                previous = rows;
            }
        }
    }

    #[test]
    fn powerline_separators_span_the_whole_cell_height() {
        for (w, h, light) in CELLS {
            for (ch, x) in [('\u{e0b0}', 0), ('\u{e0b2}', w - 1)] {
                let mask = render(ch, w, h, light);
                let base = column(&mask, w, x);
                assert!(base.iter().all(|&c| c > 0) && base[h as usize / 2] == 255, "{ch:?} at {w}x{h} covers its base edge: {base:?}");
            }
            for ch in ['\u{e0a0}', '\u{e0a1}', '\u{e0a2}', '\u{e0a3}', '\u{e0b1}', '\u{e0b3}'] {
                assert!(render(ch, w, h, light).contains(&255), "{ch:?} at {w}x{h} is drawn");
            }
        }
    }
}
