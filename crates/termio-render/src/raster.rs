//! Fonts and the glyph cache: system monospace faces found with fontdb, rasterized by swash.

mod builtin;

use crate::canvas::{Canvas, MaskGamma, Rect, Rgb};
use std::collections::HashMap;
use std::sync::Arc;
use swash::scale::image::Content;
use swash::scale::{Render, ScaleContext, Source, StrikeWith};
use swash::zeno::{Angle, Format, Transform, Vector};
use swash::{CacheKey, FontRef};

/// Families tried in order when the user picked none (or theirs is missing).
const MONOSPACE: &[&str] = &["Cascadia Mono", "Cascadia Code", "JetBrains Mono", "Consolas", "DejaVu Sans Mono", "Liberation Mono", "Noto Sans Mono", "Droid Sans Mono"];
/// Faces tried first for characters the terminal font lacks, before scanning every font.
const FALLBACK: &[&str] = &[
    "Segoe UI Symbol",
    "Segoe UI Emoji",
    "Noto Color Emoji",
    "Microsoft YaHei",
    "MS Gothic",
    "Malgun Gothic",
    "Noto Sans CJK SC",
    "Noto Sans Symbols2",
    "DejaVu Sans",
    "Segoe UI",
];

/// Where fonts installed for this user alone go: the folder fontdb reads them from.
#[cfg(windows)]
pub fn user_fonts_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE").map(|home| std::path::PathBuf::from(home).join(r"AppData\Local\Microsoft\Windows\Fonts"))
}

/// What the rasterizer makes up for a style the face lacks.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
struct Synthesis {
    /// A weight for the face's `wght` axis: a variable font's own bold.
    weight: Option<u16>,
    /// Thickened outlines, for a face with neither a bold face nor a weight axis.
    embolden: bool,
    oblique: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct GlyphStyle {
    pub bold: bool,
    pub italic: bool,
}

impl GlyphStyle {
    fn index(self) -> usize {
        self.bold as usize | (self.italic as usize) << 1
    }
}

/// Cell geometry of the terminal font at one pixel size.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FontMetrics {
    pub size: f32,
    pub cell_w: u32,
    pub cell_h: u32,
    /// Baseline, in pixels below the top of the cell.
    pub baseline: i32,
    pub underline_y: i32,
    pub strikeout_y: i32,
    pub stroke: i32,
}

pub struct Glyph {
    /// `data` holds RGBA subpixel coverage (alpha unused) instead of one byte per pixel.
    pub subpixel: bool,
    pub left: i32,
    pub top: i32,
    pub width: u32,
    pub height: u32,
    /// `data` is straight-alpha RGBA instead of a coverage mask.
    pub color: bool,
    pub data: Vec<u8>,
}

struct Face {
    /// The font file and face index, for rasterizers that open files themselves (DirectWrite).
    #[cfg_attr(not(windows), allow(dead_code))]
    file: Option<(std::path::PathBuf, u32)>,
    #[cfg_attr(not(windows), allow(dead_code))]
    emoji: bool,
    data: Arc<dyn AsRef<[u8]> + Send + Sync>,
    offset: u32,
    key: CacheKey,
}

impl Face {
    fn font(&self) -> FontRef<'_> {
        FontRef { data: (*self.data).as_ref(), offset: self.offset, key: self.key }
    }
}

#[derive(Clone, Copy)]
struct Resolved {
    face: usize,
    glyph: u16,
    synthesis: Synthesis,
}

pub struct Fonts {
    db: fontdb::Database,
    family: Option<String>,
    /// The weight of the regular text (bold text is at least 700): 500 picks "Medium" faces.
    weight: u16,
    faces: Vec<Face>,
    loaded: HashMap<fontdb::ID, usize>,
    /// The terminal face per style and what it has to fake.
    primary: [Option<(usize, Synthesis)>; 4],
    fallback: HashMap<char, Option<usize>>,
    resolved: HashMap<(char, GlyphStyle), Option<Resolved>>,
    glyphs: HashMap<(usize, u16, u32, Synthesis), Option<Glyph>>,
    /// Masks of the characters drawn without a font, by character, cell size and line width.
    builtin: HashMap<(char, u32, u32, i32), Vec<u8>>,
    scale: ScaleContext,
    #[cfg(windows)]
    dwrite: Option<crate::dwrite::DirectWrite>,
    /// How DirectWrite would blend its ClearType coverage: there is none without DirectWrite,
    /// and then glyphs are grey coverage blended with `gamma`.
    contrast: Option<crate::canvas::TextContrast>,
    gamma: Option<&'static MaskGamma>,
}

impl Fonts {
    /// Loads the system fonts; `family` is preferred over the built-in monospace list.
    pub fn new(family: Option<&str>) -> Self {
        Self::with_database(Self::system_database(), family)
    }

    /// The system fonts, read from disk: slow, so build it before taking the lock on shared fonts.
    pub fn system_database() -> fontdb::Database {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        // fontdb knows no Android font directories: without these the terminal had no font at
        // all and drew only the cursor. Droid Sans Mono is the monospace face every Android ships.
        #[cfg(target_os = "android")]
        {
            for dir in ["/system/fonts", "/product/fonts"] {
                db.load_fonts_dir(dir);
            }
            db.set_monospace_family("Droid Sans Mono");
            db.set_sans_serif_family("Roboto");
        }
        db
    }

    pub fn with_database(db: fontdb::Database, family: Option<&str>) -> Self {
        #[cfg_attr(not(windows), allow(unused_mut))]
        let mut fonts = Self::portable(db, family);
        #[cfg(windows)]
        if let Some(dwrite) = crate::dwrite::DirectWrite::new() {
            fonts.contrast = Some(dwrite.contrast());
            fonts.gamma = None;
            fonts.dwrite = Some(dwrite);
        }
        fonts
    }

    /// Fonts rasterized by swash alone, in grey with Android's text gamma: what every build
    /// without DirectWrite draws.
    fn portable(db: fontdb::Database, family: Option<&str>) -> Self {
        Self {
            db,
            family: family.map(str::to_owned),
            weight: 400,
            faces: Vec::new(),
            loaded: HashMap::new(),
            primary: [None; 4],
            fallback: HashMap::new(),
            resolved: HashMap::new(),
            glyphs: HashMap::new(),
            builtin: HashMap::new(),
            scale: ScaleContext::new(),
            #[cfg(windows)]
            dwrite: None,
            contrast: None,
            gamma: Some(MaskGamma::android()),
        }
    }

    /// The monospace families installed here that have Latin letters, sorted: what the font
    /// picker can offer (CJK extension faces are monospace too, but hold no letters to type).
    pub fn monospace_families(&self) -> Vec<String> {
        let mut families: Vec<String> = self
            .db
            .faces()
            .filter(|face| face.monospaced && self.covers(face.id, 'M') && self.covers(face.id, 'a'))
            .filter_map(|face| face.families.first().map(|(name, _)| name.clone()))
            .collect();
        families.sort_by_key(|name| name.to_lowercase());
        families.dedup();
        families
    }

    /// Whether a face of `family` at exactly `weight` is installed (Latin, like the picker's list).
    pub fn has_face(&self, family: &str, weight: u16) -> bool {
        self.db.faces().any(|face| {
            face.weight.0 == weight
                && face.style == fontdb::Style::Normal
                && face.families.iter().any(|(name, _)| name.eq_ignore_ascii_case(family))
                && self.covers(face.id, 'M')
        })
    }

    /// Switches the terminal family and weight; cached glyphs of the old ones are dropped.
    pub fn set_family(&mut self, family: Option<&str>, weight: u16) {
        // Every appearance change sends the family: an unchanged one keeps its glyphs.
        if self.family.as_deref() == family && self.weight == weight {
            return;
        }
        self.family = family.map(str::to_owned);
        self.weight = weight;
        self.primary = [None; 4];
        self.resolved.clear();
        self.glyphs.clear();
    }

    /// Replaces the font database (fonts installed since start become usable); every face and
    /// glyph of the old one is dropped.
    pub fn reload_with(&mut self, db: fontdb::Database) {
        self.db = db;
        self.faces.clear();
        self.loaded.clear();
        self.primary = [None; 4];
        self.fallback.clear();
        self.resolved.clear();
        self.glyphs.clear();
        #[cfg(windows)]
        if let Some(dwrite) = self.dwrite.as_mut() {
            dwrite.clear();
        }
    }

    fn load(&mut self, id: fontdb::ID) -> Option<usize> {
        if let Some(&index) = self.loaded.get(&id) {
            return Some(index);
        }
        // SAFETY: font files are mapped read-only; fontdb's contract is that they are not
        // modified while mapped, which holds for installed system fonts.
        let (data, face_index) = unsafe { self.db.make_shared_face_data(id) }?;
        let font = FontRef::from_index((*data).as_ref(), face_index as usize)?;
        let (offset, key) = (font.offset, font.key);
        let info = self.db.face(id);
        let file = info.and_then(|info| match &info.source {
            fontdb::Source::File(path) | fontdb::Source::SharedFile(path, _) => Some((path.clone(), info.index)),
            fontdb::Source::Binary(_) => None,
        });
        let emoji = info.is_some_and(|info| info.families.iter().any(|(name, _)| name.contains("Emoji")));
        self.faces.push(Face { file, emoji, data, offset, key });
        self.loaded.insert(id, self.faces.len() - 1);
        Some(self.faces.len() - 1)
    }

    fn primary(&mut self, style: GlyphStyle) -> Option<(usize, Synthesis)> {
        if let Some(found) = self.primary[style.index()] {
            return Some(found);
        }
        let mut families: Vec<fontdb::Family<'_>> = Vec::new();
        if let Some(family) = &self.family {
            families.push(fontdb::Family::Name(family));
        }
        families.extend(MONOSPACE.iter().map(|name| fontdb::Family::Name(name)));
        families.push(fontdb::Family::Monospace);
        let query = fontdb::Query {
            families: &families,
            weight: fontdb::Weight(if style.bold { self.weight.max(fontdb::Weight::BOLD.0) } else { self.weight }),
            stretch: fontdb::Stretch::Normal,
            style: if style.italic { fontdb::Style::Italic } else { fontdb::Style::Normal },
        };
        let id = self.db.query(&query)?;
        let info = self.db.face(id)?;
        let (weight, upright) = (info.weight.0, info.style == fontdb::Style::Normal);
        let face = self.load(id)?;
        let mut synthesis = Synthesis { oblique: style.italic && upright, ..Synthesis::default() };
        if style.bold && weight < 600 {
            // A variable font (the Windows Cascadia Mono is one face for every weight) has its
            // bold on the weight axis; others get thickened outlines, as Windows and Android fake it.
            let bold = self.weight.max(fontdb::Weight::BOLD.0) as f32;
            let axis = self.faces[face].font().variations().find_by_tag(swash::tag_from_bytes(b"wght")).filter(|axis| axis.max_value() >= 600.0);
            match axis {
                Some(axis) => synthesis.weight = Some(bold.clamp(axis.min_value(), axis.max_value()) as u16),
                None => synthesis.embolden = true,
            }
        }
        self.primary[style.index()] = Some((face, synthesis));
        Some((face, synthesis))
    }

    fn covers(&self, id: fontdb::ID, ch: char) -> bool {
        self.db
            .with_face_data(id, |data, index| FontRef::from_index(data, index as usize).is_some_and(|font| font.charmap().map(ch) != 0))
            .unwrap_or(false)
    }

    fn fallback(&mut self, ch: char) -> Option<usize> {
        if let Some(&cached) = self.fallback.get(&ch) {
            return cached;
        }
        let named = FALLBACK.iter().filter_map(|name| {
            self.db.query(&fontdb::Query { families: &[fontdb::Family::Name(name)], ..fontdb::Query::default() })
        });
        let id = named
            .chain(self.db.faces().map(|face| face.id))
            .collect::<Vec<_>>()
            .into_iter()
            .find(|&id| self.covers(id, ch));
        let face = id.and_then(|id| self.load(id));
        self.fallback.insert(ch, face);
        face
    }

    fn resolve(&mut self, ch: char, style: GlyphStyle) -> Option<Resolved> {
        if let Some(&cached) = self.resolved.get(&(ch, style)) {
            return cached;
        }
        let mut found = None;
        if let Some((face, synthesis)) = self.primary(style) {
            let glyph = self.faces[face].font().charmap().map(ch);
            if glyph != 0 {
                found = Some(Resolved { face, glyph, synthesis });
            }
        }
        if found.is_none()
            && let Some(face) = self.fallback(ch)
        {
            let glyph = self.faces[face].font().charmap().map(ch);
            if glyph != 0 {
                found = Some(Resolved { face, glyph, synthesis: Synthesis::default() });
            }
        }
        self.resolved.insert((ch, style), found);
        found
    }

    /// Cell geometry at `size` pixels per em. Falls back to a plausible grid when no font loads.
    pub fn metrics(&mut self, size: f32) -> FontMetrics {
        let Some((face, _)) = self.primary(GlyphStyle::default()) else {
            let cell_h = (size * 1.3).ceil().max(1.0) as u32;
            return FontMetrics {
                size,
                cell_w: (size * 0.6).ceil().max(1.0) as u32,
                cell_h,
                baseline: (size).ceil() as i32,
                underline_y: cell_h as i32 - 2,
                strikeout_y: cell_h as i32 / 2,
                stroke: 1,
            };
        };
        let font = self.faces[face].font();
        let metrics = font.metrics(&[]).scale(size);
        let advance = font.glyph_metrics(&[]).scale(size).advance_width(font.charmap().map('M'));
        let cell_h = (metrics.ascent + metrics.descent + metrics.leading).ceil().max(1.0) as u32;
        let baseline = (metrics.ascent + metrics.leading / 2.0).round() as i32;
        let stroke = metrics.stroke_size.round().max(1.0) as i32;
        FontMetrics {
            size,
            cell_w: advance.round().max(1.0) as u32,
            cell_h,
            baseline,
            underline_y: ((baseline as f32 - metrics.underline_offset).round() as i32).clamp(baseline + 1, cell_h as i32 - stroke),
            strikeout_y: ((baseline as f32 - metrics.strikeout_offset).round() as i32).clamp(0, cell_h as i32 - stroke),
            stroke,
        }
    }

    /// The rasterized glyph of `ch`, from the terminal font or the first font that has it.
    pub fn glyph(&mut self, ch: char, style: GlyphStyle, size: f32) -> Option<&Glyph> {
        let resolved = self.resolve(ch, style)?;
        let synthesis = resolved.synthesis;
        let key = (resolved.face, resolved.glyph, (size * 64.0) as u32, synthesis);
        #[cfg(windows)]
        if !self.glyphs.contains_key(&key) && !self.faces[resolved.face].emoji
            && let (Some(dwrite), Some((path, index))) = (self.dwrite.as_mut(), self.faces[resolved.face].file.as_ref())
            && let Some(glyph) = dwrite.glyph(resolved.face, path, *index, resolved.glyph, size, synthesis.weight, synthesis.embolden, synthesis.oblique)
        {
            self.glyphs.insert(key, Some(glyph));
        }
        if !self.glyphs.contains_key(&key) {
            let font = self.faces[resolved.face].font();
            let weight = synthesis.weight.map(|weight| ("wght", weight as f32));
            // The context keeps the last scaler's variation coordinates: cleared, or regular text
            // drawn after bold comes out bold.
            let builder = self.scale.builder(font).normalized_coords(std::iter::empty::<swash::NormalizedCoord>());
            let mut scaler = builder.size(size).hint(true).variations(weight).build();
            let mut render = Render::new(&[Source::ColorOutline(0), Source::ColorBitmap(StrikeWith::BestFit), Source::Outline]);
            // Subpixel (ClearType-like) coverage only where it is blended as DirectWrite blends
            // ClearType. Elsewhere grey, as Android draws text: phone panels are no RGB stripes
            // (PenTile, BGR, rotated), so subpixel samples show as colour fringes.
            render.format(if self.contrast.is_some() { Format::Subpixel } else { Format::Alpha });
            let oblique = synthesis.oblique.then(|| Transform::skew(Angle::from_degrees(12.0), Angle::from_degrees(0.0)));
            render.transform(oblique);
            if synthesis.embolden {
                // FreeType's faux bold, which Android applies: stems grow by 1/24 em (swash moves
                // right edges out by twice the strength, FreeType by the strength). Left edges
                // stay, so the growth is moved back by half to spread it over both sides: grown
                // only rightward it is cut off by the cell. No further than the free space left
                // of the ink, or the cell cuts off its left side instead.
                let strength = size / 48.0;
                let left = scaler.scale_outline(resolved.glyph).map_or(0.0, |mut outline| {
                    outline.embolden(strength, strength);
                    if let Some(oblique) = &oblique {
                        outline.transform(oblique);
                    }
                    outline.bounds().min.x
                });
                render.embolden(strength).offset(Vector::new(-strength.min(left.max(0.0)), 0.0));
            }
            let glyph = render.render(&mut scaler, resolved.glyph).map(|image| Glyph {
                left: image.placement.left,
                top: image.placement.top,
                width: image.placement.width,
                height: image.placement.height,
                color: image.content == Content::Color,
                subpixel: image.content == Content::SubpixelMask,
                data: image.data,
            });
            self.glyphs.insert(key, glyph);
        }
        self.glyphs.get(&key)?.as_ref()
    }

    /// Draws `ch` with its origin at the left of the cell whose top-left corner is (`x`, `y`);
    /// box drawing, block and Powerline characters fill exactly that cell, from no font.
    #[allow(clippy::too_many_arguments)]
    pub fn draw(&mut self, canvas: &mut Canvas, ch: char, style: GlyphStyle, metrics: &FontMetrics, x: i32, y: i32, color: Rgb, clip: Rect) {
        let (contrast, gamma) = (self.contrast, self.gamma);
        if builtin::covers(ch) {
            let (width, height) = (metrics.cell_w, metrics.cell_h);
            let mask = self.builtin.entry((ch, width, height, metrics.stroke)).or_insert_with(|| builtin::render(ch, width, height, metrics.stroke));
            canvas.draw_mask(Rect::new(x, y, width as i32, height as i32), mask, color, clip, gamma);
            return;
        }
        let Some(glyph) = self.glyph(ch, style, metrics.size) else {
            return;
        };
        let area = Rect::new(x + glyph.left, y + metrics.baseline - glyph.top, glyph.width as i32, glyph.height as i32);
        if glyph.color {
            canvas.draw_rgba(area, &glyph.data, clip);
        } else if glyph.subpixel {
            canvas.draw_subpixel(area, &glyph.data, color, clip, contrast.as_ref());
        } else {
            canvas.draw_mask(area, &glyph.data, color, clip, gamma);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_monospace_families_are_listed_once_and_sorted() {
        let fonts = Fonts::new(None);
        let families = fonts.monospace_families();
        assert!(!families.is_empty(), "this system has monospace fonts");
        let mut sorted = families.clone();
        sorted.sort_by_key(|name| name.to_lowercase());
        sorted.dedup();
        assert_eq!(families, sorted);
    }

    fn primary_weight(fonts: &mut Fonts, style: GlyphStyle) -> u16 {
        let (slot, _) = fonts.primary(style).expect("a terminal face");
        let id = fonts.loaded.iter().find(|&(_, &loaded)| loaded == slot).map(|(&id, _)| id).unwrap();
        fonts.db.face(id).unwrap().weight.0
    }

    /// `source` registered as "Test Mono" at each of `weights`, upright.
    fn as_test_mono(source: fontdb::Source, index: u32, weights: &[u16]) -> fontdb::Database {
        let mut db = fontdb::Database::new();
        for &weight in weights {
            db.push_face_info(fontdb::FaceInfo {
                id: fontdb::ID::dummy(),
                source: source.clone(),
                index,
                families: vec![("Test Mono".into(), fontdb::Language::English_UnitedStates)],
                post_script_name: format!("TestMono-{weight}"),
                style: fontdb::Style::Normal,
                weight: fontdb::Weight(weight),
                stretch: fontdb::Stretch::Normal,
                monospaced: true,
            });
        }
        db
    }

    /// "Test Mono" in regular, medium and bold faces, each the data of one system monospace font.
    fn test_mono() -> fontdb::Database {
        let system = Fonts::new(None);
        let face = system.db.faces().find(|face| face.monospaced && system.covers(face.id, 'M')).expect("this system has a Latin monospace font");
        let data: Vec<u8> = system.db.with_face_data(face.id, |data, _| data.to_vec()).unwrap();
        as_test_mono(fontdb::Source::Binary(std::sync::Arc::new(data)), face.index, &[400, 500, 700])
    }

    const REGULAR: GlyphStyle = GlyphStyle { bold: false, italic: false };
    const BOLD: GlyphStyle = GlyphStyle { bold: true, italic: false };

    /// `text` in white on black, one cell per character.
    fn white_on_black(fonts: &mut Fonts, text: &str, style: GlyphStyle, size: f32) -> (Canvas, FontMetrics) {
        let metrics = fonts.metrics(size);
        let (w, h) = (metrics.cell_w as i32, metrics.cell_h as i32);
        let mut canvas = Canvas::new(metrics.cell_w * text.chars().count() as u32, metrics.cell_h);
        canvas.fill_rect(canvas.bounds(), Rgb(0, 0, 0));
        for (column, ch) in text.chars().enumerate() {
            let x = column as i32 * w;
            fonts.draw(&mut canvas, ch, style, &metrics, x, 0, Rgb(255, 255, 255), Rect::new(x, 0, w, h));
        }
        (canvas, metrics)
    }

    fn ink(canvas: &Canvas) -> u64 {
        canvas.pixels().as_chunks::<4>().0.iter().map(|pixel| pixel[1] as u64).sum()
    }

    /// The first cell across the middle of the x-height.
    fn x_height_row(canvas: &Canvas, metrics: &FontMetrics) -> Vec<u8> {
        let y = (metrics.baseline - (metrics.size * 0.25) as i32) as u32;
        (0..metrics.cell_w).map(|x| canvas.pixels()[((y * canvas.width() + x) * 4 + 1) as usize]).collect()
    }

    /// Whether the three stems of an `m` stay apart: each counter between them keeps a pixel under
    /// 3/4 of the brightest, as designed bold faces (Consolas Bold at 13 px) do. Bold that blobs
    /// fills them in.
    fn counters_stay_open(row: &[u8]) -> bool {
        let max = row.iter().max().copied().unwrap_or(0) as u32;
        let stem = |value: u8| value as u32 * 4 >= max * 3;
        let stems = stem(row[0]) as usize + row.windows(2).filter(|pair| !stem(pair[0]) && stem(pair[1])).count();
        max > 0 && stems >= 3
    }

    /// Whether `face` is a variable font with a weight axis up to bold.
    fn has_weight_axis(db: &fontdb::Database, face: &fontdb::FaceInfo) -> bool {
        db.with_face_data(face.id, |data, index| {
            FontRef::from_index(data, index as usize)
                .and_then(|font| font.variations().find_by_tag(swash::tag_from_bytes(b"wght")))
                .is_some_and(|axis| axis.max_value() >= 700.0)
        })
        .unwrap_or(false)
    }

    #[test]
    fn bold_cells_draw_heavier_than_regular_without_closing_counters() {
        let system = Fonts::new(None);
        let weight_axis = |face: &fontdb::FaceInfo| has_weight_axis(&system.db, face);
        // How fontdb sees a font with no bold face, and a variable one (one regular face).
        let single = system.db.faces().find(|face| face.monospaced && system.covers(face.id, 'm') && !weight_axis(face)).expect("a static monospace font");
        let mut cases = vec![("single weight", single)];
        cases.extend(system.db.faces().find(|face| face.monospaced && system.covers(face.id, 'm') && weight_axis(face)).map(|face| ("variable", face)));
        for (kind, face) in cases {
            let db = as_test_mono(face.source.clone(), face.index, &[400]);
            let rasterizers = [("default", Fonts::with_database(db.clone(), Some("Test Mono"))), ("portable", Fonts::portable(db, Some("Test Mono")))];
            for (rasterizer, mut fonts) in rasterizers {
                for size in [13.0, 20.0, 34.0] {
                    let case = format!("{kind} {:?} {rasterizer} {size}px", face.families[0].0);
                    let (regular, _) = white_on_black(&mut fonts, "mwdb", REGULAR, size);
                    let (bold, _) = white_on_black(&mut fonts, "mwdb", BOLD, size);
                    assert!(ink(&bold) > ink(&regular) * 11 / 10, "{case}: bold {} vs regular {}", ink(&bold), ink(&regular));
                    let (m, metrics) = white_on_black(&mut fonts, "m", BOLD, size);
                    let row = x_height_row(&m, &metrics);
                    assert!(counters_stay_open(&row), "{case}: the bold m keeps its counters: {row:?}");
                    if rasterizer == "portable" {
                        // Glyphs first drawn after bold ones stay regular.
                        let (after_bold, _) = white_on_black(&mut fonts, "pq", REGULAR, size);
                        let (fresh, _) = white_on_black(&mut Fonts::portable(fonts.db.clone(), Some("Test Mono")), "pq", REGULAR, size);
                        assert!(after_bold.pixels() == fresh.pixels(), "{case}: regular after bold");
                    }
                }
            }
        }
    }

    /// Ink of `ch` drawn unclipped on the middle of 3×3 cells: (in its cell, left of it, all
    /// around it).
    fn ink_in_and_around_the_cell(fonts: &mut Fonts, ch: char, style: GlyphStyle, size: f32) -> (u64, u64, u64) {
        let metrics = fonts.metrics(size);
        let (w, h) = (metrics.cell_w, metrics.cell_h);
        let mut canvas = Canvas::new(w * 3, h * 3);
        canvas.fill_rect(canvas.bounds(), Rgb(0, 0, 0));
        let everywhere = canvas.bounds();
        fonts.draw(&mut canvas, ch, style, &metrics, w as i32, h as i32, Rgb(255, 255, 255), everywhere);
        let (mut inside, mut left, mut around) = (0, 0, 0);
        for (i, pixel) in canvas.pixels().as_chunks::<4>().0.iter().enumerate() {
            let (x, y) = (i as u32 % (w * 3), i as u32 / (w * 3));
            if (w..2 * w).contains(&x) && (h..2 * h).contains(&y) {
                inside += pixel[1] as u64;
            } else {
                around += pixel[1] as u64;
                if x < w {
                    left += pixel[1] as u64;
                }
            }
        }
        (inside, left, around)
    }

    /// Where a glyph's coverage is centred across, in pixels right of its origin.
    fn coverage_centre(glyph: &Glyph) -> f64 {
        let samples = if glyph.subpixel { 3 } else { 1 };
        let row = glyph.width as usize * if glyph.subpixel { 4 } else { 1 };
        let (mut ink, mut moment) = (0.0, 0.0);
        for (i, &coverage) in glyph.data.iter().enumerate() {
            let (x, sample) = if glyph.subpixel { (i % row / 4, i % 4) } else { (i % row, 0) };
            if sample < samples {
                ink += coverage as f64;
                moment += coverage as f64 * (glyph.left as f64 + x as f64 + (sample as f64 + 0.5) / samples as f64);
            }
        }
        moment / ink
    }

    #[test]
    fn faked_bold_grows_both_sides_alike_so_the_cell_keeps_its_right_side() {
        let system = Fonts::new(None);
        let single = system.db.faces().find(|face| face.monospaced && system.covers(face.id, 'm') && !has_weight_axis(&system.db, face)).expect("a static monospace font");
        // Its m and n fill the cell but for a fraction of a pixel on each side: grown rightward
        // only, the cell cut off the right of their last stem.
        let lucida = system.db.query(&fontdb::Query { families: &[fontdb::Family::Name("Lucida Console")], ..Default::default() }).and_then(|id| system.db.face(id));
        let mut cases = vec![(single, false)];
        cases.extend(lucida.map(|face| (face, true)));
        for (face, fills_cell) in cases {
            let db = as_test_mono(face.source.clone(), face.index, &[400]);
            let rasterizers = [("default", Fonts::with_database(db.clone(), Some("Test Mono"))), ("portable", Fonts::portable(db, Some("Test Mono")))];
            for (rasterizer, mut fonts) in rasterizers {
                for size in [13.0, 20.0, 34.0] {
                    let case = format!("{:?} {rasterizer} {size}px", face.families[0].0);
                    // With room on their left, glyphs grow alike on both sides and keep their
                    // centre; grown rightward, they move right by half the growth, a quarter pixel
                    // and more at these sizes.
                    let text = "|!:;";
                    let moved: f64 = text.chars().map(|ch| coverage_centre(fonts.glyph(ch, BOLD, size).unwrap()) - coverage_centre(fonts.glyph(ch, REGULAR, size).unwrap())).sum();
                    let moved = moved / text.chars().count() as f64;
                    assert!(moved.abs() < 0.15, "{case}: bold glyphs sit {moved:+.3} px off the regular ones");
                    for ch in "mn".chars().filter(|_| fills_cell) {
                        let (inside, _, around) = ink_in_and_around_the_cell(&mut fonts, ch, BOLD, size);
                        assert_eq!(around, 0, "{case}: bold {ch} spills {around} of {} ink out of its cell", inside + around);
                    }
                }
                // Its M, C and W start less than half the growth from the cell's left: moved back
                // by all of it, the cell cut off their left stem.
                for size in [13.0, 14.0, 16.0].into_iter().filter(|_| fills_cell) {
                    for ch in "MCW".chars() {
                        let (_, regular, _) = ink_in_and_around_the_cell(&mut fonts, ch, REGULAR, size);
                        let (inside, bold, around) = ink_in_and_around_the_cell(&mut fonts, ch, BOLD, size);
                        assert!(bold <= regular, "{:?} {rasterizer} {size}px: bold {ch} spills {bold} of {} ink left of its cell, regular {regular}", face.families[0].0, inside + around);
                    }
                }
            }
        }
    }

    #[test]
    fn the_portable_rasterizer_draws_grey_text_without_colour_fringes() {
        let mut fonts = Fonts::portable(Fonts::system_database(), None);
        let (canvas, _) = white_on_black(&mut fonts, "Wm@e", REGULAR, 16.0);
        let pixels = canvas.pixels().as_chunks::<4>().0;
        assert!(pixels.iter().any(|pixel| pixel[1] > 0 && pixel[1] < 255), "edges are antialiased");
        assert!(pixels.iter().all(|pixel| pixel[0] == pixel[1] && pixel[1] == pixel[2]), "white text on black stays grey");
    }

    #[test]
    fn box_drawing_needs_no_font_and_joins_from_cell_to_cell() {
        let mut fonts = Fonts::with_database(fontdb::Database::new(), None);
        let metrics = fonts.metrics(16.0);
        let (w, h) = (metrics.cell_w as i32, metrics.cell_h as i32);
        let mut canvas = Canvas::new(metrics.cell_w * 3, metrics.cell_h * 3);
        canvas.fill_rect(canvas.bounds(), Rgb(0, 0, 0));
        for (row, line) in ["┌─┐", "│ │", "└─┘"].iter().enumerate() {
            for (column, ch) in line.chars().enumerate() {
                let (x, y) = (column as i32 * w, row as i32 * h);
                fonts.draw(&mut canvas, ch, REGULAR, &metrics, x, y, Rgb(255, 255, 255), Rect::new(x, y, w, h));
            }
        }
        let lit = |x: i32, y: i32| canvas.pixels()[((y * w * 3 + x) * 4) as usize] == 255;
        let left = (0..w).find(|&x| lit(x, h + h / 2)).expect("the left side is drawn");
        let top = (0..h).find(|&y| lit(w + w / 2, y)).expect("the top side is drawn");
        let (right, bottom) = (left + 2 * w, top + 2 * h);
        assert!((top..=bottom).all(|y| lit(left, y) && lit(right, y)), "the sides run unbroken from corner to corner");
        assert!((left..=right).all(|x| lit(x, top) && lit(x, bottom)), "the top and bottom run unbroken from corner to corner");
    }

    #[test]
    fn a_medium_weight_draws_the_medium_face_and_bold_stays_bold() {
        let mut fonts = Fonts::with_database(test_mono(), Some("Test Mono"));
        assert!(fonts.has_face("Test Mono", 500) && !fonts.has_face("Test Mono", 600));
        assert_eq!(primary_weight(&mut fonts, GlyphStyle::default()), 400);
        fonts.set_family(Some("Test Mono"), 500);
        assert_eq!(primary_weight(&mut fonts, GlyphStyle::default()), 500);
        assert_eq!(primary_weight(&mut fonts, GlyphStyle { bold: true, italic: false }), 700);
        fonts.set_family(Some("Test Mono"), 400);
        assert_eq!(primary_weight(&mut fonts, GlyphStyle::default()), 400, "going back to regular drops the medium face");
    }

    #[test]
    fn reloading_finds_fonts_added_since_and_forgets_the_old_faces() {
        let mut fonts = Fonts::with_database(fontdb::Database::new(), None);
        assert!(fonts.monospace_families().is_empty());
        fonts.metrics(16.0);
        fonts.reload_with(Fonts::system_database());
        assert!(!fonts.monospace_families().is_empty());
        assert!(fonts.glyph('A', GlyphStyle::default(), 16.0).is_some(), "the reloaded fonts draw");
    }

    #[test]
    fn system_monospace_font_gives_a_grid_and_glyphs() {
        let mut fonts = Fonts::new(None);
        let metrics = fonts.metrics(16.0);
        assert!(metrics.cell_w >= 6 && metrics.cell_w <= 16, "{metrics:?}");
        assert!(metrics.cell_h >= 14 && metrics.cell_h <= 32, "{metrics:?}");
        assert!(metrics.baseline > 0 && metrics.baseline < metrics.cell_h as i32);
        let glyph = fonts.glyph('A', GlyphStyle::default(), 16.0).expect("the terminal font has an A");
        assert!(glyph.width > 0 && glyph.height > 0 && !glyph.color);
        assert!(glyph.data.iter().any(|&coverage| coverage > 0));
        assert!(!glyph.subpixel || glyph.data.len() == glyph.width as usize * glyph.height as usize * 4);
        assert!(fonts.glyph(' ', GlyphStyle::default(), 16.0).is_none_or(|space| space.data.iter().all(|&c| c == 0)));
        assert!(fonts.glyph('A', GlyphStyle { bold: true, italic: true }, 16.0).is_some());
    }

    #[test]
    fn drawing_a_glyph_changes_pixels_inside_the_clip_only() {
        let mut fonts = Fonts::new(None);
        let metrics = fonts.metrics(16.0);
        let mut canvas = Canvas::new(metrics.cell_w * 2, metrics.cell_h);
        canvas.fill_rect(canvas.bounds(), Rgb(0, 0, 0));
        let cell = Rect::new(0, 0, metrics.cell_w as i32, metrics.cell_h as i32);
        fonts.draw(&mut canvas, 'W', GlyphStyle::default(), &metrics, 0, 0, Rgb(255, 255, 255), cell);
        let lit = |x0: u32, x1: u32| {
            (0..metrics.cell_h).any(|y| (x0..x1).any(|x| canvas.pixels()[((y * canvas.width() + x) * 4) as usize] > 0))
        };
        assert!(lit(0, metrics.cell_w));
        assert!(!lit(metrics.cell_w, metrics.cell_w * 2));
    }
}
