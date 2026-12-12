/// An opaque sRGB colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Rgb(pub u8, pub u8, pub u8);

/// A pixel rectangle; empty when either side is not positive.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Self { x, y, w, h }
    }

    pub fn is_empty(&self) -> bool {
        self.w <= 0 || self.h <= 0
    }

    pub fn union(self, other: Rect) -> Rect {
        if self.is_empty() {
            return other;
        }
        if other.is_empty() {
            return self;
        }
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        let right = (self.x + self.w).max(other.x + other.w);
        let bottom = (self.y + self.h).max(other.y + other.h);
        Rect::new(x, y, right - x, bottom - y)
    }

    pub fn intersect(self, other: Rect) -> Rect {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let right = (self.x + self.w).min(other.x + other.w);
        let bottom = (self.y + self.h).min(other.y + other.h);
        Rect::new(x, y, (right - x).max(0), (bottom - y).max(0))
    }
}

/// The frame a session paints into: BGRA, packed rows, always opaque.
pub struct Canvas {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
}

/// DirectWrite's blending of ClearType text, for coverage taken raw from `CreateAlphaTexture`:
/// the enhanced contrast and gamma of the user's text settings, as Windows Terminal applies them
/// (github.com/lhecker/dwrite-hlsl, MIT). Without it light text on a dark background reads washed
/// out and soft.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextContrast {
    ratios: [f32; 4],
    enhanced_contrast: f32,
}

/// DirectWrite's alpha-correction ratios for a gamma-encoded target, gamma 1.0 to 2.2 by tenths
/// (already divided by 4, as DirectWrite keeps them).
const GAMMA_RATIOS: [[f32; 4]; 13] = [
    [0.0000 / 4.0, -0.0000 / 4.0, 0.0000 / 4.0, -0.0000 / 4.0],
    [0.0166 / 4.0, -0.0807 / 4.0, 0.2227 / 4.0, -0.0751 / 4.0],
    [0.0350 / 4.0, -0.1760 / 4.0, 0.4325 / 4.0, -0.1370 / 4.0],
    [0.0543 / 4.0, -0.2821 / 4.0, 0.6302 / 4.0, -0.1876 / 4.0],
    [0.0739 / 4.0, -0.3963 / 4.0, 0.8167 / 4.0, -0.2287 / 4.0],
    [0.0933 / 4.0, -0.5161 / 4.0, 0.9926 / 4.0, -0.2616 / 4.0],
    [0.1121 / 4.0, -0.6395 / 4.0, 1.1588 / 4.0, -0.2877 / 4.0],
    [0.1300 / 4.0, -0.7649 / 4.0, 1.3159 / 4.0, -0.3080 / 4.0],
    [0.1469 / 4.0, -0.8911 / 4.0, 1.4644 / 4.0, -0.3234 / 4.0],
    [0.1627 / 4.0, -1.0170 / 4.0, 1.6051 / 4.0, -0.3347 / 4.0],
    [0.1773 / 4.0, -1.1420 / 4.0, 1.7385 / 4.0, -0.3426 / 4.0],
    [0.1908 / 4.0, -1.2652 / 4.0, 1.8650 / 4.0, -0.3476 / 4.0],
    [0.2031 / 4.0, -1.3864 / 4.0, 1.9851 / 4.0, -0.3501 / 4.0],
];

impl TextContrast {
    /// From the system's text rendering `gamma` (1.8 unless tuned) and ClearType `enhanced_contrast` (0.5).
    pub fn new(gamma: f32, enhanced_contrast: f32) -> Self {
        let norm13 = (0x10000 as f64 / (255.0 * 255.0) * 4.0) as f32;
        let norm24 = (0x100 as f64 / 255.0 * 4.0) as f32;
        let index = ((gamma * 10.0 + 0.5) as i32).clamp(10, 22) as usize - 10;
        let row = GAMMA_RATIOS[index];
        Self { ratios: [norm13 * row[0], norm24 * row[1], norm13 * row[2], norm24 * row[3]], enhanced_contrast: enhanced_contrast.max(0.0) }
    }

    /// The contrast for text of `color`: full for dark text, none for light text (DirectWrite's
    /// light-on-dark adjustment), whose edges the gamma correction in `blend` lifts instead.
    pub fn boost(&self, color: Rgb) -> f32 {
        let lightness = (0.30 * color.0 as f32 + 0.59 * color.1 as f32 + 0.11 * color.2 as f32) / 255.0;
        self.enhanced_contrast * (lightness * -4.0 + 3.0).clamp(0.0, 1.0)
    }

    /// One channel of `ink` over `under` at raw coverage `coverage`, with `k` from `boost`.
    pub fn blend(&self, ink: u8, under: u8, coverage: u8, k: f32) -> u8 {
        let a = coverage as f32 / 255.0;
        let a = a * (k + 1.0) / (a * k + 1.0);
        let f = ink as f32 / 255.0;
        let [g0, g1, g2, g3] = self.ratios;
        let a = (a + a * (1.0 - a) * ((g0 * f + g1) * a + (g2 * f + g3))).clamp(0.0, 1.0);
        (under as f32 + (ink as f32 - under as f32) * a).round() as u8
    }
}

/// Skia's correction of grey text coverage, which Android applies to all its text: coverage is
/// adjusted per text luminance so that mixing it straight in sRGB looks like mixing in a space of
/// exponent `gamma` against a background guessed as the text's inverse. Without it light text on
/// a dark background reads thin and dark text on a light one smudged.
#[derive(Debug)]
pub struct MaskGamma {
    /// Coverage corrections for eight text luminance steps.
    tables: [[u8; 256]; 8],
    gamma: f32,
}

impl MaskGamma {
    /// Android builds Skia with a gamma of 1.4 and no contrast (SK_GAMMA_EXPONENT, SK_GAMMA_CONTRAST).
    pub fn android() -> &'static Self {
        static ANDROID: std::sync::OnceLock<MaskGamma> = std::sync::OnceLock::new();
        ANDROID.get_or_init(|| Self::new(1.4, 0.0))
    }

    fn new(gamma: f32, contrast: f32) -> Self {
        let mut tables = [[0u8; 256]; 8];
        for (step, table) in tables.iter_mut().enumerate() {
            // Three bits of luminance spread over 0..=255, as Skia keys its tables.
            let text = (step << 5 | step << 2 | step >> 1) as f32 / 255.0;
            let background = 1.0 - text;
            let (linear_text, linear_background) = (text.powf(gamma), background.powf(gamma));
            let contrast = contrast * linear_background;
            for (coverage, slot) in table.iter_mut().enumerate() {
                let a = coverage as f32 / 255.0;
                let a = a + (1.0 - a) * contrast * a;
                let wanted = (linear_text * a + linear_background * (1.0 - a)).powf(1.0 / gamma);
                *slot = ((wanted - background) / (text - background) * 255.0).round().clamp(0.0, 255.0) as u8;
            }
        }
        Self { tables, gamma }
    }

    /// The coverage correction for text of `color`, by its luminance.
    fn table(&self, color: Rgb) -> &[u8; 256] {
        let luma = |channel: u8| (channel as f32 / 255.0).powf(self.gamma);
        let luminance = (0.2126 * luma(color.0) + 0.7152 * luma(color.1) + 0.0722 * luma(color.2)).powf(1.0 / self.gamma);
        &self.tables[((luminance * 255.0).round() as usize >> 5).min(7)]
    }
}

/// `ink` over `under` at coverage `a`, mixed straight in sRGB.
fn mix_srgb(ink: u8, under: u8, a: u8) -> u8 {
    let a = a as u32;
    ((ink as u32 * a + under as u32 * (255 - a) + 127) / 255) as u8
}

/// sRGB byte → linear light in 12 bits, and linear light (12 bits) → sRGB byte.
fn gamma_tables() -> &'static ([u16; 256], [u8; 4096]) {
    static TABLES: std::sync::OnceLock<([u16; 256], [u8; 4096])> = std::sync::OnceLock::new();
    TABLES.get_or_init(|| {
        let mut to_linear = [0u16; 256];
        for (value, slot) in to_linear.iter_mut().enumerate() {
            let s = value as f32 / 255.0;
            let l = if s <= 0.04045 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) };
            *slot = (l * 65535.0).round() as u16;
        }
        let mut to_srgb = [0u8; 4096];
        for (value, slot) in to_srgb.iter_mut().enumerate() {
            let l = value as f32 / 4095.0;
            let s = if l <= 0.003_130_8 { l * 12.92 } else { 1.055 * l.powf(1.0 / 2.4) - 0.055 };
            *slot = (s * 255.0).round() as u8;
        }
        (to_linear, to_srgb)
    })
}

impl Canvas {
    pub fn new(width: u32, height: u32) -> Self {
        let mut canvas = Self { width: 0, height: 0, pixels: Vec::new() };
        canvas.resize(width, height);
        canvas
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn pixels(&self) -> &[u8] {
        &self.pixels
    }

    pub fn bounds(&self) -> Rect {
        Rect::new(0, 0, self.width as i32, self.height as i32)
    }

    /// Changes the size; the content is undefined until repainted.
    pub fn resize(&mut self, width: u32, height: u32) {
        self.width = width;
        self.height = height;
        self.pixels.clear();
        self.pixels.resize(width as usize * height as usize * 4, 255);
    }

    pub fn fill_rect(&mut self, rect: Rect, color: Rgb) {
        let rect = rect.intersect(self.bounds());
        if rect.is_empty() {
            return;
        }
        let stride = self.width as usize * 4;
        let bgra = [color.2, color.1, color.0, 255];
        for y in rect.y..rect.y + rect.h {
            let start = y as usize * stride + rect.x as usize * 4;
            for pixel in self.pixels[start..start + rect.w as usize * 4].as_chunks_mut::<4>().0 {
                *pixel = bgra;
            }
        }
    }

    /// Blends an 8-bit coverage mask of `color` into the canvas, clipped to `clip`; `glyph` is the
    /// box the mask covers. With `gamma` the coverage is corrected for the colour and mixed
    /// straight in sRGB, as Android draws text; without, it is mixed in linear light.
    pub fn draw_mask(&mut self, glyph: Rect, mask: &[u8], color: Rgb, clip: Rect, gamma: Option<&MaskGamma>) {
        let area = glyph.intersect(clip).intersect(self.bounds());
        if area.is_empty() || mask.len() < glyph.w as usize * glyph.h as usize {
            return;
        }
        let table = gamma.map(|gamma| gamma.table(color));
        let stride = self.width as usize * 4;
        for py in area.y..area.y + area.h {
            let source = (py - glyph.y) as usize * glyph.w as usize + (area.x - glyph.x) as usize;
            let target = py as usize * stride + area.x as usize * 4;
            let row = &mut self.pixels[target..target + area.w as usize * 4];
            for (pixel, &coverage) in row.as_chunks_mut::<4>().0.iter_mut().zip(&mask[source..source + area.w as usize]) {
                match table.map_or(coverage, |table| table[coverage as usize]) {
                    0 => {}
                    255 => pixel[..3].copy_from_slice(&[color.2, color.1, color.0]),
                    coverage if table.is_some() => {
                        pixel[0] = mix_srgb(color.2, pixel[0], coverage);
                        pixel[1] = mix_srgb(color.1, pixel[1], coverage);
                        pixel[2] = mix_srgb(color.0, pixel[2], coverage);
                    }
                    _ => {
                        // Blend in linear light. Mixing sRGB values directly makes antialiased
                        // edges too dark for light text on a dark background: strokes look thin
                        // and soft, which read as blurry letters.
                        let (to_linear, to_srgb) = gamma_tables();
                        let a = coverage as u32;
                        let inverse = 255 - a;
                        let mix = |ink: u8, under: u8| {
                            let value = (to_linear[ink as usize] as u32 * a + to_linear[under as usize] as u32 * inverse) / 255;
                            to_srgb[(value >> 4) as usize]
                        };
                        pixel[0] = mix(color.2, pixel[0]);
                        pixel[1] = mix(color.1, pixel[1]);
                        pixel[2] = mix(color.0, pixel[2]);
                    }
                }
            }
        }
    }

    /// Blends RGBA subpixel coverage of `color`, each channel by its own sample. With `contrast`,
    /// the raw coverage gets the gamma and contrast correction DirectWrite applies to its own text.
    pub fn draw_subpixel(&mut self, glyph: Rect, mask: &[u8], color: Rgb, clip: Rect, contrast: Option<&TextContrast>) {
        let area = glyph.intersect(clip).intersect(self.bounds());
        if area.is_empty() || mask.len() < glyph.w as usize * glyph.h as usize * 4 {
            return;
        }
        let k = contrast.map_or(0.0, |contrast| contrast.boost(color));
        let mix = |ink: u8, under: u8, a: u8| -> u8 {
            match a {
                0 => under,
                255 => ink,
                _ => match contrast {
                    Some(contrast) => contrast.blend(ink, under, a, k),
                    // Straight sRGB mixing, as GDI does: linear-light mixing makes light strokes
                    // swell and look bold and smeared.
                    None => mix_srgb(ink, under, a),
                },
            }
        };
        let stride = self.width as usize * 4;
        for py in area.y..area.y + area.h {
            let source = ((py - glyph.y) as usize * glyph.w as usize + (area.x - glyph.x) as usize) * 4;
            let target = py as usize * stride + area.x as usize * 4;
            let row = &mut self.pixels[target..target + area.w as usize * 4];
            for (pixel, sample) in row.as_chunks_mut::<4>().0.iter_mut().zip(mask[source..source + area.w as usize * 4].as_chunks::<4>().0) {
                // Canvas pixels are BGRA; samples are R, G, B.
                pixel[2] = mix(color.0, pixel[2], sample[0]);
                pixel[1] = mix(color.1, pixel[1], sample[1]);
                pixel[0] = mix(color.2, pixel[0], sample[2]);
            }
        }
    }

    /// Blends straight-alpha RGBA pixels (colour glyphs); `glyph` is the box the pixels cover.
    pub fn draw_rgba(&mut self, glyph: Rect, data: &[u8], clip: Rect) {
        let area = glyph.intersect(clip).intersect(self.bounds());
        if area.is_empty() || data.len() < glyph.w as usize * glyph.h as usize * 4 {
            return;
        }
        let stride = self.width as usize * 4;
        for py in area.y..area.y + area.h {
            let source = ((py - glyph.y) as usize * glyph.w as usize + (area.x - glyph.x) as usize) * 4;
            let target = py as usize * stride + area.x as usize * 4;
            let row = &mut self.pixels[target..target + area.w as usize * 4];
            let pixels = data[source..source + area.w as usize * 4].as_chunks::<4>().0;
            for (pixel, rgba) in row.as_chunks_mut::<4>().0.iter_mut().zip(pixels) {
                let a = rgba[3] as u32;
                if a == 0 {
                    continue;
                }
                let inverse = 255 - a;
                pixel[0] = ((rgba[2] as u32 * a + pixel[0] as u32 * inverse + 127) / 255) as u8;
                pixel[1] = ((rgba[1] as u32 * a + pixel[1] as u32 * inverse + 127) / 255) as u8;
                pixel[2] = ((rgba[0] as u32 * a + pixel[2] as u32 * inverse + 127) / 255) as u8;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neutral_text_settings_blend_like_a_plain_mix() {
        let neutral = TextContrast::new(1.0, 0.0);
        for coverage in [1u8, 64, 128, 200, 254] {
            let plain = ((255u32 * coverage as u32 + 127) / 255) as u8;
            assert!(neutral.blend(255, 0, coverage, neutral.boost(Rgb(255, 255, 255))).abs_diff(plain) <= 1, "coverage {coverage}");
        }
    }

    #[test]
    fn light_text_on_dark_gets_the_contrast_windows_gives_it() {
        let windows = TextContrast::new(1.8, 0.5);
        let k = windows.boost(Rgb(230, 230, 230));
        assert_eq!(k, 0.0, "light text gets no contrast boost");
        assert_eq!(windows.boost(Rgb(20, 20, 20)), 0.5, "dark text gets the full boost");
        // A partly covered edge of a light stroke over black ends up brighter than a plain mix,
        // through the gamma correction: the washed-out, blurry look came from leaving it out.
        let plain = ((230u32 * 128 + 127) / 255) as u8;
        assert!(windows.blend(230, 0, 128, k) > plain);
        assert_eq!(windows.blend(230, 0, 0, k), 0);
        assert_eq!(windows.blend(230, 0, 255, k), 230);
    }

    #[test]
    fn rect_union_and_intersection() {
        let a = Rect::new(0, 0, 10, 10);
        let b = Rect::new(5, 5, 10, 10);
        assert_eq!(a.union(b), Rect::new(0, 0, 15, 15));
        assert_eq!(a.intersect(b), Rect::new(5, 5, 5, 5));
        assert!(a.intersect(Rect::new(20, 20, 5, 5)).is_empty());
        assert_eq!(Rect::default().union(b), b);
    }

    #[test]
    fn fill_and_mask_clip_to_the_canvas() {
        let mut canvas = Canvas::new(4, 2);
        canvas.fill_rect(Rect::new(-2, -2, 4, 3), Rgb(10, 20, 30));
        assert_eq!(&canvas.pixels()[..4], &[30, 20, 10, 255]);
        assert_eq!(&canvas.pixels()[8..12], &[255, 255, 255, 255]);
        canvas.draw_mask(Rect::new(3, 1, 4, 4), &[255; 16], Rgb(1, 2, 3), canvas.bounds(), None);
        assert_eq!(&canvas.pixels()[28..32], &[3, 2, 1, 255]);
        canvas.draw_mask(Rect::new(0, 0, 1, 1), &[128], Rgb(0, 0, 0), canvas.bounds(), None);
        // Half coverage blends in linear light: half of (30, 20, 10) is brighter than 15, 10, 5.
        assert_eq!(&canvas.pixels()[..4], &[19, 11, 5, 255]);
    }

    fn mask_over(under: Rgb, ink: Rgb, coverage: u8, gamma: Option<&MaskGamma>) -> u8 {
        let mut canvas = Canvas::new(1, 1);
        canvas.fill_rect(canvas.bounds(), under);
        canvas.draw_mask(canvas.bounds(), &[coverage], ink, canvas.bounds(), gamma);
        canvas.pixels()[1]
    }

    #[test]
    fn android_text_gamma_lifts_light_edges_and_thins_dark_ones() {
        let android = MaskGamma::android();
        let (white, black) = (Rgb(255, 255, 255), Rgb(0, 0, 0));
        for coverage in [0u8, 255] {
            assert_eq!(mask_over(black, white, coverage, Some(android)), coverage, "no coverage and full coverage stay exact");
            assert_eq!(mask_over(white, black, coverage, Some(android)), 255 - coverage);
        }
        let plain = mix_srgb(255, 0, 128);
        // Light text on dark: edges brighter than a plain mix, so strokes keep their weight, yet
        // short of the linear-light mix that swells them.
        let light = mask_over(black, white, 128, Some(android));
        assert!(light > plain && light < mask_over(black, white, 128, None), "{light}");
        // Dark text on light: edges lighter than a plain mix, so strokes do not smudge.
        let dark = mask_over(white, black, 128, Some(android));
        assert!(dark > 255 - plain, "{dark}");
        let ramp: Vec<u8> = (0..=255).map(|coverage| mask_over(black, white, coverage, Some(android))).collect();
        assert!(ramp.windows(2).all(|pair| pair[0] <= pair[1]), "more coverage never draws less");
    }
}
