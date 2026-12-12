//! Glyphs rasterized by DirectWrite, the engine behind Windows Terminal and the rest of the
//! system: its hinting and ClearType filtering are what Windows text looks like, which a
//! portable rasterizer does not match at terminal sizes.

use crate::raster::Glyph;
use std::collections::HashMap;
use std::path::Path;
use windows::Win32::Graphics::DirectWrite::*;
use windows::core::{HSTRING, Interface, PCWSTR};

pub struct DirectWrite {
    factory: IDWriteFactory,
    faces: HashMap<(usize, Option<u16>, bool, bool), Option<IDWriteFontFace>>,
}

// SAFETY: the factory is created shared (free-threaded) and the faces are only used behind the
// `Fonts` mutex, one thread at a time.
unsafe impl Send for DirectWrite {}

impl DirectWrite {
    pub fn new() -> Option<Self> {
        // SAFETY: plain factory creation.
        let factory: IDWriteFactory = unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED) }.ok()?;
        Some(Self { factory, faces: HashMap::new() })
    }

    /// The user's text gamma and ClearType contrast (ClearType Tuner), to blend raw coverage the
    /// way DirectWrite blends its own text; Windows' defaults when they cannot be read.
    pub fn contrast(&self) -> crate::canvas::TextContrast {
        // SAFETY: plain getters on a params object created here.
        let read = unsafe { self.factory.CreateRenderingParams() }.ok().map(|params| unsafe { (params.GetGamma(), params.GetEnhancedContrast()) });
        let (gamma, enhanced) = read.unwrap_or((1.8, 0.5));
        crate::canvas::TextContrast::new(gamma, enhanced)
    }

    /// Drops the faces: the slots they were cached under now name other fonts.
    pub fn clear(&mut self) {
        self.faces.clear();
    }

    fn face(&mut self, slot: usize, path: &Path, index: u32, weight: Option<u16>, bold: bool, italic: bool) -> Option<IDWriteFontFace> {
        self.faces
            .entry((slot, weight, bold, italic))
            .or_insert_with(|| {
                let wide = HSTRING::from(path.as_os_str());
                // SAFETY: the path outlives the calls; out-parameters are locals.
                unsafe {
                    let file = self.factory.CreateFontFileReference(PCWSTR(wide.as_ptr()), None).ok()?;
                    let (mut supported, mut file_type, mut face_type, mut count) = (Default::default(), DWRITE_FONT_FILE_TYPE_UNKNOWN, DWRITE_FONT_FACE_TYPE_UNKNOWN, 0u32);
                    file.Analyze(&mut supported, &mut file_type, Some(&mut face_type), &mut count).ok()?;
                    if !supported.as_bool() {
                        return None;
                    }
                    let mut simulations = DWRITE_FONT_SIMULATIONS_NONE;
                    if bold {
                        simulations |= DWRITE_FONT_SIMULATIONS_BOLD;
                    }
                    if italic {
                        simulations |= DWRITE_FONT_SIMULATIONS_OBLIQUE;
                    }
                    match weight {
                        // A variable font's instance at that weight: the plain face is its default.
                        Some(weight) => {
                            let axis = [DWRITE_FONT_AXIS_VALUE { axisTag: DWRITE_FONT_AXIS_TAG_WEIGHT, value: weight as f32 }];
                            let resource = self.factory.cast::<IDWriteFactory6>().ok()?.CreateFontResource(&file, index).ok()?;
                            resource.CreateFontFace(simulations, &axis).ok()?.cast().ok()
                        }
                        None => self.factory.CreateFontFace(face_type, &[Some(file)], index, simulations).ok(),
                    }
                }
            })
            .clone()
    }

    /// ClearType coverage of one glyph at `size` pixels per em, as RGBA subpixel samples.
    /// `weight` sets a variable font's weight axis; `bold` and `italic` simulate what the face lacks.
    #[allow(clippy::too_many_arguments)]
    pub fn glyph(&mut self, slot: usize, path: &Path, index: u32, glyph: u16, size: f32, weight: Option<u16>, bold: bool, italic: bool) -> Option<Glyph> {
        let face = self.face(slot, path, index, weight, bold, italic)?;
        let indices = [glyph];
        let advances = [0f32];
        let offsets = [DWRITE_GLYPH_OFFSET::default()];
        let run = DWRITE_GLYPH_RUN {
            fontFace: std::mem::ManuallyDrop::new(Some(face)),
            fontEmSize: size,
            glyphCount: 1,
            glyphIndices: indices.as_ptr(),
            glyphAdvances: advances.as_ptr(),
            glyphOffsets: offsets.as_ptr(),
            isSideways: false.into(),
            bidiLevel: 0,
        };
        // SAFETY: the run's arrays outlive the analysis; the face reference is released below.
        let result = unsafe {
            (|| {
                // ClearType smoothing across only: the symmetric mode also smooths vertically,
                // which smears every horizontal stroke (the bar of an E, the top of a T) over two
                // grey pixel rows and reads as blurry text.
                let render = |origin: f32| {
                    let analysis = self
                        .factory
                        .CreateGlyphRunAnalysis(&run, 1.0, None, DWRITE_RENDERING_MODE_NATURAL, DWRITE_MEASURING_MODE_NATURAL, origin, 0.0)
                        .ok()?;
                    let bounds = analysis.GetAlphaTextureBounds(DWRITE_TEXTURE_CLEARTYPE_3x1).ok()?;
                    let (width, height) = ((bounds.right - bounds.left).max(0) as usize, (bounds.bottom - bounds.top).max(0) as usize);
                    let mut rgb = vec![0u8; width * height * 3];
                    if !rgb.is_empty() {
                        analysis.CreateAlphaTexture(DWRITE_TEXTURE_CLEARTYPE_3x1, &bounds, &mut rgb).ok()?;
                    }
                    Some((bounds, rgb))
                };
                let (mut bounds, mut rgb) = render(0.0)?;
                // The bold simulation widens strokes rightward only, by 1/50 em rounded up to whole
                // pixels (measured): the glyph is moved back by half, or the cell cuts off its right
                // side, but no further than the free space left of its ink, or it cuts off the left.
                if bold && !rgb.is_empty() {
                    let row = (bounds.right - bounds.left) as usize * 3;
                    let first = rgb.chunks(row).filter_map(|samples| samples.iter().position(|&coverage| coverage > 0)).min();
                    let free = first.map_or(0.0, |first| (bounds.left as f32 + first as f32 / 3.0).max(0.0));
                    let shift = ((size / 50.0).ceil() / 2.0).min(free);
                    if shift > 0.0 {
                        (bounds, rgb) = render(-shift)?;
                    }
                }
                let (width, height) = ((bounds.right - bounds.left).max(0) as u32, (bounds.bottom - bounds.top).max(0) as u32);
                if width == 0 || height == 0 {
                    return Some(Glyph { subpixel: true, left: 0, top: 0, width: 0, height: 0, color: false, data: Vec::new() });
                }
                let data = rgb.as_chunks::<3>().0.iter().flat_map(|&[r, g, b]| [r, g, b, 0]).collect();
                Some(Glyph { subpixel: true, left: bounds.left, top: -bounds.top, width, height, color: false, data })
            })()
        };
        drop(std::mem::ManuallyDrop::into_inner(run.fontFace));
        result
    }
}
