// SilicTS bounded TrueType glyf profile for the pinned LVGL tinyTTF backend.
// This is not an OpenType sanitizer. CFF, collections, point-attached composite
// glyphs, variable fonts and unsupported cmap formats are rejected. Keep this aligned with the
// native parser, including its corrected GPOS-relative lookup-list offsets.
use crate::Result;

const MAX_FILE: usize = 4 * 1024 * 1024;
const MAX_POINTS: usize = 8192;
const MAX_VERTICES: usize = 16384;
const MAX_COMPONENTS: usize = 64;
const MAX_DEPTH: usize = 16;
const MAX_EXPANDED_CALLS: usize = 65536;

#[derive(Clone, Copy)]
struct Data<'a>(&'a [u8]);
impl<'a> Data<'a> {
    fn range(self, at: usize, length: usize) -> Result<&'a [u8]> {
        self.0
            .get(at..at.checked_add(length).ok_or("font offset overflow")?)
            .ok_or_else(|| "truncated TrueType table".into())
    }
    fn u8(self, at: usize) -> Result<u8> {
        Ok(self.range(at, 1)?[0])
    }
    fn u16(self, at: usize) -> Result<usize> {
        Ok(u16::from_be_bytes(self.range(at, 2)?.try_into().unwrap()) as usize)
    }
    fn i16(self, at: usize) -> Result<i32> {
        Ok(i16::from_be_bytes(self.range(at, 2)?.try_into().unwrap()) as i32)
    }
    fn u32(self, at: usize) -> Result<usize> {
        Ok(u32::from_be_bytes(self.range(at, 4)?.try_into().unwrap()) as usize)
    }
    fn at(self, at: usize) -> Result<Self> {
        Ok(Self(
            self.range(
                at,
                self.0
                    .len()
                    .checked_sub(at)
                    .ok_or("font offset out of range")?,
            )?,
        ))
    }
}
fn require(value: bool, error: &str) -> Result<()> {
    if value {
        Ok(())
    } else {
        Err(error.into())
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct Shape {
    vertices: usize,
    calls: usize,
    x: f64,
    y: f64,
    depth: usize,
}
struct Component {
    glyph: usize,
    matrix: [f64; 6],
}
enum Glyph {
    Simple(Shape),
    Compound(Vec<Component>),
}

/// Validate the exact immutable bytes before passing them to tinyTTF. Native
/// callers must also bound font sizes to 1..256 and Unicode input to 0..0x10ffff.
pub fn validate_true_type(bytes: &[u8]) -> Result<()> {
    require(
        (12..=MAX_FILE).contains(&bytes.len()),
        "TrueType font size limit exceeded",
    )?;
    let data = Data(bytes);
    require(
        data.u32(0)? == 0x0001_0000 || data.range(0, 4)? == b"true",
        "only single TrueType glyf fonts are supported",
    )?;
    let count = data.u16(4)?;
    require((1..=64).contains(&count), "invalid TrueType table count")?;
    data.range(12, count * 16)?;
    let mut tables = Vec::new();
    for i in 0..count {
        let p = 12 + i * 16;
        let tag: [u8; 4] = data.range(p, 4)?.try_into().unwrap();
        require(
            !tables.iter().any(|(old, _, _)| *old == tag),
            "duplicate TrueType table",
        )?;
        let start = data.u32(p + 8)?;
        let length = data.u32(p + 12)?;
        require(
            start >= 12 + count * 16,
            "TrueType table overlaps directory",
        )?;
        data.range(start, length)?;
        require(
            !tables
                .iter()
                .any(|(_, a, n)| length != 0 && *n != 0 && start < a + n && *a < start + length),
            "overlapping TrueType tables",
        )?;
        tables.push((tag, start, length));
    }
    require(
        !tables
            .iter()
            .any(|(tag, _, _)| matches!(tag, b"CFF " | b"CFF2" | b"fvar" | b"gvar")),
        "CFF and variable fonts are unsupported",
    )?;
    let table = |tag: &[u8; 4]| -> Result<Data<'_>> {
        let (_, at, len) = tables
            .iter()
            .find(|(t, _, _)| t == tag)
            .ok_or("missing required TrueType table")?;
        Ok(Data(data.range(*at, *len)?))
    };
    let head = table(b"head")?;
    head.range(0, 54)?;
    require(head.u32(12)? == 0x5f0f_3cf5, "invalid TrueType head magic")?;
    let em = head.u16(18)?;
    require((16..=16384).contains(&em), "invalid TrueType unitsPerEm")?;
    let loca_format = head.i16(50)?;
    require(
        loca_format == 0 || loca_format == 1,
        "unsupported TrueType loca format",
    )?;
    let maxp = table(b"maxp")?;
    maxp.range(0, 6)?;
    require(
        maxp.u32(0)? == 0x0001_0000,
        "unsupported TrueType maxp format",
    )?;
    let glyphs = maxp.u16(4)?;
    // stb's legacy kern key uses a signed glyph1 << 16 expression.
    require(
        (1..=32768).contains(&glyphs),
        "TrueType glyph count exceeds supported profile",
    )?;
    let hhea = table(b"hhea")?;
    hhea.range(0, 36)?;
    let metrics = hhea.u16(34)?;
    require(
        metrics > 0 && metrics <= glyphs,
        "invalid TrueType horizontal metric count",
    )?;
    require(
        hhea.i16(4)? > hhea.i16(6)?,
        "invalid TrueType vertical metrics",
    )?;
    table(b"hmtx")?.range(0, metrics * 4 + (glyphs - metrics) * 2)?;
    let glyf = table(b"glyf")?;
    let loca = table(b"loca")?;
    let stride = if loca_format == 0 { 2 } else { 4 };
    loca.range(0, (glyphs + 1) * stride)?;
    let mut offsets = Vec::with_capacity(glyphs + 1);
    for i in 0..=glyphs {
        let offset = if stride == 2 {
            loca.u16(i * 2)? * 2
        } else {
            loca.u32(i * 4)?
        };
        require(
            offset <= glyf.0.len() && offsets.last().is_none_or(|last| *last <= offset),
            "invalid TrueType glyph offset",
        )?;
        offsets.push(offset);
    }
    let mut shapes = Vec::with_capacity(glyphs);
    let mut outline_budget = MAX_FILE;
    for i in 0..glyphs {
        shapes.push(glyph(
            Data(glyf.range(offsets[i], offsets[i + 1] - offsets[i])?),
            em,
            glyphs,
            &mut outline_budget,
        )?);
    }
    let mut colors = vec![0u8; glyphs];
    let mut expanded = vec![Shape::default(); glyphs];
    for i in 0..glyphs {
        expand(i, &shapes, &mut colors, &mut expanded, 0, em)?;
    }
    cmap(table(b"cmap")?, glyphs)?;
    if tables.iter().any(|(tag, _, _)| tag == b"kern") {
        kern(table(b"kern")?, glyphs)?;
    }
    if tables.iter().any(|(tag, _, _)| tag == b"GPOS") {
        gpos(table(b"GPOS")?, glyphs)?;
    }
    Ok(())
}

fn glyph(data: Data<'_>, em: usize, glyphs: usize, budget: &mut usize) -> Result<Glyph> {
    spend(budget, 1)?;
    if data.0.is_empty() {
        return Ok(Glyph::Simple(Shape {
            calls: 1,
            ..Shape::default()
        }));
    }
    data.range(0, 10)?;
    let contours = data.i16(0)?;
    let (x0, y0, x1, y1) = (data.i16(2)?, data.i16(4)?, data.i16(6)?, data.i16(8)?);
    require(
        x0 <= x1 && y0 <= y1 && [x0, y0, x1, y1].iter().all(|v| v.abs() <= (em * 4) as i32),
        "TrueType glyph bounds exceed supported profile",
    )?;
    if contours == 0 {
        return Ok(Glyph::Simple(Shape {
            calls: 1,
            ..Shape::default()
        }));
    }
    if contours > 0 {
        let contours = contours as usize;
        require(contours <= 1024, "too many glyph contours")?;
        spend(budget, contours)?;
        let mut ends = Vec::with_capacity(contours);
        for c in 0..contours {
            let end = data.u16(10 + c * 2)?;
            require(
                ends.last().is_none_or(|last| *last < end),
                "unordered glyph contour endpoints",
            )?;
            ends.push(end);
        }
        let points = ends[contours - 1] + 1;
        require(
            points <= MAX_POINTS && points + 2 * contours <= MAX_VERTICES,
            "glyph vertex limit exceeded",
        )?;
        spend(budget, points)?;
        let instructions = data.u16(10 + contours * 2)?;
        let mut cursor = 12 + contours * 2;
        data.range(cursor, instructions)?;
        cursor += instructions;
        let mut flags = Vec::with_capacity(points);
        while flags.len() < points {
            let flag = data.u8(cursor)?;
            cursor += 1;
            require(flag & 128 == 0, "reserved glyph flag")?;
            let repeat = if flag & 8 != 0 {
                let n = data.u8(cursor)? as usize;
                cursor += 1;
                n + 1
            } else {
                1
            };
            require(
                repeat <= points - flags.len(),
                "glyph flag repeat exceeds points",
            )?;
            flags.resize(flags.len() + repeat, flag);
        }
        let mut start = 0;
        for end in &ends {
            require(
                flags[start] & 1 != 0 || *end > start,
                "off-curve singleton contour is unsupported",
            )?;
            start = end + 1;
        }
        let mut bounds = [0f64; 2];
        for axis in 0..2 {
            let mut position = 0i32;
            for &flag in &flags {
                let short = if axis == 0 { 2 } else { 4 };
                let positive = if axis == 0 { 16 } else { 32 };
                let delta = if flag & short != 0 {
                    let v = data.u8(cursor)? as i32;
                    cursor += 1;
                    if flag & positive != 0 {
                        v
                    } else {
                        -v
                    }
                } else if flag & positive == 0 {
                    let v = data.i16(cursor)?;
                    cursor += 2;
                    v
                } else {
                    0
                };
                position += delta;
                require(
                    (-32768..=32767).contains(&position),
                    "glyph coordinate overflow",
                )?;
                // Off-curve controls may lie outside the glyph's outline box.
                require(
                    position.abs() <= (em * 4) as i32,
                    "glyph coordinate exceeds supported profile",
                )?;
                bounds[axis] = bounds[axis].max(position.abs() as f64);
            }
        }
        return Ok(Glyph::Simple(Shape {
            vertices: points + 2 * contours,
            calls: 1,
            x: bounds[0],
            y: bounds[1],
            depth: 0,
        }));
    }
    require(contours == -1, "unsupported compound glyph contour marker")?;
    let mut components = Vec::new();
    let mut cursor = 10;
    let mut instructions = false;
    loop {
        spend(budget, 1)?;
        require(
            components.len() < MAX_COMPONENTS,
            "too many compound glyph components",
        )?;
        let flags = data.u16(cursor)?;
        let id = data.u16(cursor + 2)?;
        cursor += 4;
        require(id < glyphs, "compound glyph index out of range")?;
        require(
            flags & 2 != 0,
            "point-attached compound glyphs are unsupported",
        )?;
        require(
            flags & !0x1fef == 0 && (flags & (8 | 64 | 128)).count_ones() <= 1,
            "invalid compound glyph flags",
        )?;
        let mut matrix = [1., 0., 0., 1., 0., 0.];
        if flags & 1 != 0 {
            matrix[4] = data.i16(cursor)? as f64;
            matrix[5] = data.i16(cursor + 2)? as f64;
            cursor += 4;
        } else {
            matrix[4] = data.u8(cursor)? as i8 as f64;
            matrix[5] = data.u8(cursor + 1)? as i8 as f64;
            cursor += 2;
        }
        if flags & 8 != 0 {
            matrix[0] = data.i16(cursor)? as f64 / 16384.;
            matrix[3] = matrix[0];
            cursor += 2;
        } else if flags & 64 != 0 {
            matrix[0] = data.i16(cursor)? as f64 / 16384.;
            matrix[3] = data.i16(cursor + 2)? as f64 / 16384.;
            cursor += 4;
        } else if flags & 128 != 0 {
            for value in &mut matrix[..4] {
                *value = data.i16(cursor)? as f64 / 16384.;
                cursor += 2;
            }
        }
        components.push(Component { glyph: id, matrix });
        instructions |= flags & 256 != 0;
        if flags & 32 == 0 {
            break;
        }
    }
    if instructions {
        let count = data.u16(cursor)?;
        data.range(cursor + 2, count)?;
    }
    Ok(Glyph::Compound(components))
}

fn expand(
    id: usize,
    glyphs: &[Glyph],
    colors: &mut [u8],
    cache: &mut [Shape],
    depth: usize,
    em: usize,
) -> Result<Shape> {
    require(
        depth <= MAX_DEPTH && colors[id] != 1,
        "cyclic or deeply nested compound glyph",
    )?;
    if colors[id] == 2 {
        require(
            depth + cache[id].depth <= MAX_DEPTH,
            "compound glyph nesting limit exceeded",
        )?;
        return Ok(cache[id]);
    }
    colors[id] = 1;
    let shape = match &glyphs[id] {
        Glyph::Simple(shape) => *shape,
        Glyph::Compound(parts) => {
            let mut result = Shape {
                calls: 1,
                ..Shape::default()
            };
            for part in parts {
                let child = expand(part.glyph, glyphs, colors, cache, depth + 1, em)?;
                result.vertices += child.vertices;
                require(
                    result.vertices <= MAX_VERTICES,
                    "expanded compound glyph vertex limit exceeded",
                )?;
                // Native shape extraction does not memoize shared components.
                // Empty glyphs still cost a recursive call, so vertex limits
                // alone cannot bound expansion of a compound DAG.
                result.calls += child.calls;
                require(
                    result.calls <= MAX_EXPANDED_CALLS,
                    "expanded compound glyph work limit exceeded",
                )?;
                result.depth = result.depth.max(child.depth + 1);
                let [a, b, c, d, x, y] = part.matrix;
                let scale_x = (a * a + b * b).sqrt();
                let scale_y = (c * c + d * d).sqrt();
                let xmax = scale_x * (a.abs() * child.x + c.abs() * child.y + x.abs());
                let ymax = scale_y * (b.abs() * child.x + d.abs() * child.y + y.abs());
                require(
                    xmax <= 32760.
                        && ymax <= 32760.
                        && xmax + 1. <= (em * 8) as f64
                        && ymax + 1. <= (em * 8) as f64,
                    "compound glyph transformed coordinate overflow",
                )?;
                // Conservative absolute bounds accumulate translations through
                // composites; bundled Montserrat needs more than the simple
                // glyph's 4em cap. At <=8em and size<=256 quadratic flattening
                // remains bounded, and all native allocation products fit u32.
                result.x = result.x.max(xmax + 1.);
                result.y = result.y.max(ymax + 1.);
            }
            result
        }
    };
    colors[id] = 2;
    cache[id] = shape;
    Ok(shape)
}

fn cmap(data: Data<'_>, glyphs: usize) -> Result<()> {
    require(data.u16(0)? == 0, "unsupported cmap version")?;
    let count = data.u16(2)?;
    require(count <= 64, "too many cmap encodings")?;
    data.range(4, count * 8)?;
    let mut selected = None;
    for i in 0..count {
        let p = 4 + i * 8;
        let platform = data.u16(p)?;
        let encoding = data.u16(p + 2)?;
        if platform == 0 || platform == 3 && (encoding == 1 || encoding == 10) {
            selected = Some(data.u32(p + 4)?);
        }
    }
    let data = data.at(selected.ok_or("font has no supported Unicode cmap")?)?;
    let format = data.u16(0)?;
    let length = if format == 12 || format == 13 {
        data.u32(4)?
    } else {
        data.u16(2)?
    };
    let data = Data(data.range(0, length)?);
    let valid = |id: usize| require(id < glyphs, "cmap glyph index out of range");
    match format {
        0 => {
            require(length >= 6, "truncated cmap format 0")?;
            for &id in data.range(6, length - 6)? {
                valid(id as usize)?;
            }
        }
        6 => {
            data.range(0, 10)?;
            let first = data.u16(6)?;
            let count = data.u16(8)?;
            require(first + count <= 65536, "cmap range overflow")?;
            for i in 0..count {
                valid(data.u16(10 + i * 2)?)?;
            }
        }
        4 => {
            let doubled = data.u16(6)?;
            require(
                doubled > 0 && doubled % 2 == 0,
                "invalid cmap segment count",
            )?;
            let n = doubled / 2;
            data.range(0, 16 + 8 * n)?;
            let power = 1usize << (usize::BITS - 1 - n.leading_zeros());
            require(
                data.u16(8)? == power * 2
                    && data.u16(10)? == power.trailing_zeros() as usize
                    && data.u16(12)? == n * 2 - power * 2,
                "invalid cmap binary search parameters",
            )?;
            let mut previous = None;
            for i in 0..n {
                let end = data.u16(14 + i * 2)?;
                let start = data.u16(16 + n * 2 + i * 2)?;
                require(
                    start <= end && previous.is_none_or(|last| start > last),
                    "unordered cmap segments",
                )?;
                previous = Some(end);
                let delta = data.i16(16 + n * 4 + i * 2)?;
                let base = 16 + n * 6 + i * 2;
                let offset = data.u16(base)?;
                require(offset % 2 == 0, "unaligned cmap glyph offset")?;
                for cp in start..=end {
                    let id = if offset == 0 {
                        (cp as i32 + delta) as u16 as usize
                    } else {
                        data.u16(base + offset + 2 * (cp - start))?
                    };
                    valid(id)?;
                }
            }
            require(previous == Some(65535), "cmap requires terminal segment")?;
        }
        12 | 13 => {
            data.range(0, 16)?;
            let n = data.u32(12)?;
            require(n <= 65536, "too many cmap groups")?;
            data.range(16, n * 12)?;
            let mut previous = None;
            for i in 0..n {
                let p = 16 + i * 12;
                let start = data.u32(p)?;
                let end = data.u32(p + 4)?;
                let glyph = data.u32(p + 8)?;
                require(
                    start <= end && end <= 0x10ffff && previous.is_none_or(|last| start > last),
                    "invalid cmap Unicode range",
                )?;
                valid(glyph)?;
                if format == 12 {
                    valid(
                        glyph
                            .checked_add(end - start)
                            .ok_or("cmap glyph overflow")?,
                    )?;
                }
                previous = Some(end);
            }
        }
        _ => return Err("unsupported TrueType cmap format".into()),
    }
    Ok(())
}

fn kern(data: Data<'_>, glyphs: usize) -> Result<()> {
    require(data.u16(0)? == 0, "unsupported kern table version")?;
    if data.u16(2)? == 0 {
        return Ok(());
    }
    data.range(0, 10)?;
    if data.u16(8)? != 1 {
        return Ok(());
    }
    let n = data.u16(10)?;
    data.range(0, 18 + n * 6)?;
    let mut previous = None;
    for i in 0..n {
        let p = 18 + i * 6;
        let left = data.u16(p)?;
        let right = data.u16(p + 2)?;
        require(
            left < glyphs && right < glyphs && previous.is_none_or(|last| (left, right) > last),
            "invalid kern glyph pair",
        )?;
        previous = Some((left, right));
    }
    Ok(())
}

fn spend(budget: &mut usize, amount: usize) -> Result<()> {
    *budget = budget
        .checked_sub(amount)
        .ok_or("font validation work limit exceeded")?;
    Ok(())
}
fn coverage(data: Data<'_>, glyphs: usize, budget: &mut usize) -> Result<usize> {
    let format = data.u16(0)?;
    let count = data.u16(2)?;
    let mut maximum = 0;
    let mut previous = None;
    spend(budget, count)?;
    match format {
        1 => {
            for i in 0..count {
                let id = data.u16(4 + i * 2)?;
                require(
                    id < glyphs && previous.is_none_or(|last| id > last),
                    "invalid GPOS coverage glyph",
                )?;
                previous = Some(id);
            }
            maximum = count;
        }
        2 => {
            for i in 0..count {
                let p = 4 + i * 6;
                let start = data.u16(p)?;
                let end = data.u16(p + 2)?;
                let index = data.u16(p + 4)?;
                require(
                    start <= end
                        && end < glyphs
                        && previous.is_none_or(|last| start > last)
                        && index == maximum,
                    "invalid GPOS coverage range",
                )?;
                maximum += end - start + 1;
                previous = Some(end);
            }
        }
        _ => return Err("unsupported GPOS coverage format".into()),
    }
    Ok(maximum)
}
fn classes(data: Data<'_>, glyphs: usize, classes: usize, budget: &mut usize) -> Result<()> {
    require(classes > 0, "empty GPOS class table")?;
    match data.u16(0)? {
        1 => {
            let start = data.u16(2)?;
            let count = data.u16(4)?;
            spend(budget, count)?;
            require(start + count <= glyphs, "GPOS class glyph out of range")?;
            for i in 0..count {
                require(data.u16(6 + 2 * i)? < classes, "GPOS class out of range")?;
            }
        }
        2 => {
            let count = data.u16(2)?;
            spend(budget, count)?;
            let mut previous = None;
            for i in 0..count {
                let p = 4 + i * 6;
                let start = data.u16(p)?;
                let end = data.u16(p + 2)?;
                require(
                    start <= end
                        && end < glyphs
                        && previous.is_none_or(|last| start > last)
                        && data.u16(p + 4)? < classes,
                    "invalid GPOS class range",
                )?;
                previous = Some(end);
            }
        }
        _ => return Err("unsupported GPOS class definition".into()),
    }
    Ok(())
}
fn gpos(data: Data<'_>, glyphs: usize) -> Result<()> {
    data.range(0, 10)?;
    require(
        data.u16(0)? == 1 && data.u16(2)? == 0,
        "unsupported GPOS version",
    )?;
    let list = data.at(data.u16(8)?)?;
    let count = list.u16(0)?;
    require(count <= 1024, "too many GPOS lookups")?;
    list.range(2, count * 2)?;
    let mut subtables = 0;
    // Offset sharing must not multiply an otherwise bounded file into billions
    // of repeated coverage/pair-set traversals at load time.
    let mut budget = MAX_FILE;
    for i in 0..count {
        let lookup = list.at(list.u16(2 + i * 2)?)?;
        lookup.range(0, 6)?;
        let kind = lookup.u16(0)?;
        if kind != 2 {
            continue;
        }
        let n = lookup.u16(4)?;
        subtables += n;
        require(subtables <= 4096, "too many GPOS subtables")?;
        lookup.range(6, n * 2)?;
        for j in 0..n {
            let table = lookup.at(lookup.u16(6 + j * 2)?)?;
            let format = table.u16(0)?;
            let covered = coverage(table.at(table.u16(2)?)?, glyphs, &mut budget)?;
            if covered == 0 {
                continue;
            }
            require(
                format == 1 || format == 2,
                "unsupported GPOS pair positioning",
            )?;
            let first = table.u16(4)?;
            let second = table.u16(6)?;
            // tinyTTF skips all other value-record formats without reading them.
            if first != 4 || second != 0 {
                continue;
            }
            if format == 1 {
                let pairs = table.u16(8)?;
                spend(&mut budget, pairs)?;
                require(covered <= pairs, "GPOS coverage exceeds pair-set table")?;
                table.range(10, pairs * 2)?;
                for k in 0..pairs {
                    let pair = table.at(table.u16(10 + 2 * k)?)?;
                    let count = pair.u16(0)?;
                    spend(&mut budget, count)?;
                    pair.range(2, count * 4)?;
                    let mut previous = None;
                    for q in 0..count {
                        let id = pair.u16(2 + q * 4)?;
                        require(
                            id < glyphs && previous.is_none_or(|last| id > last),
                            "invalid GPOS pair glyph",
                        )?;
                        previous = Some(id);
                    }
                }
            } else {
                let first_count = table.u16(12)?;
                let second_count = table.u16(14)?;
                classes(table.at(table.u16(8)?)?, glyphs, first_count, &mut budget)?;
                classes(table.at(table.u16(10)?)?, glyphs, second_count, &mut budget)?;
                let length = first_count
                    .checked_mul(second_count)
                    .and_then(|n| n.checked_mul(2))
                    .ok_or("GPOS class matrix overflow")?;
                table.range(16, length)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    fn w16(bytes: &mut [u8], at: usize, n: usize) {
        bytes[at..at + 2].copy_from_slice(&(n as u16).to_be_bytes());
    }
    fn w32(bytes: &mut [u8], at: usize, n: usize) {
        bytes[at..at + 4].copy_from_slice(&(n as u32).to_be_bytes());
    }
    pub(crate) fn fixture() -> Vec<u8> {
        let mut head = vec![0; 54];
        w32(&mut head, 0, 0x10000);
        w32(&mut head, 12, 0x5f0f3cf5);
        w16(&mut head, 18, 1000);
        let mut hhea = vec![0; 36];
        w32(&mut hhea, 0, 0x10000);
        w16(&mut hhea, 4, 800);
        w16(&mut hhea, 6, (-200i16) as u16 as usize);
        w16(&mut hhea, 34, 2);
        let mut maxp = vec![0; 32];
        w32(&mut maxp, 0, 0x10000);
        w16(&mut maxp, 4, 2);
        let mut hmtx = vec![0; 8];
        w16(&mut hmtx, 0, 600);
        w16(&mut hmtx, 4, 600);
        let mut glyf = vec![0; 30];
        w16(&mut glyf, 0, 1);
        w16(&mut glyf, 6, 500);
        w16(&mut glyf, 8, 700);
        w16(&mut glyf, 10, 2);
        glyf[14..17].copy_from_slice(&[1, 1, 1]);
        w16(&mut glyf, 19, 500);
        w16(&mut glyf, 21, (-500i16) as u16 as usize);
        w16(&mut glyf, 27, 700);
        let mut loca = vec![0; 6];
        w16(&mut loca, 4, 15);
        let mut cmap = vec![0; 274];
        w16(&mut cmap, 2, 1);
        w16(&mut cmap, 4, 3);
        w16(&mut cmap, 6, 1);
        w32(&mut cmap, 8, 12);
        w16(&mut cmap, 14, 262);
        cmap[18 + 65] = 1;
        let tables = [
            (b"head", head),
            (b"hhea", hhea),
            (b"maxp", maxp),
            (b"hmtx", hmtx),
            (b"glyf", glyf),
            (b"loca", loca),
            (b"cmap", cmap),
        ];
        let mut bytes = vec![0; 12 + tables.len() * 16];
        w32(&mut bytes, 0, 0x10000);
        w16(&mut bytes, 4, tables.len());
        for (i, (tag, table)) in tables.into_iter().enumerate() {
            while bytes.len() % 4 != 0 {
                bytes.push(0);
            }
            let offset = bytes.len();
            let p = 12 + i * 16;
            bytes[p..p + 4].copy_from_slice(tag);
            w32(&mut bytes, p + 8, offset);
            w32(&mut bytes, p + 12, table.len());
            bytes.extend(table);
        }
        bytes
    }
    fn table_offset(bytes: &[u8], tag: &[u8; 4]) -> usize {
        let data = Data(bytes);
        (0..data.u16(4).unwrap())
            .find_map(|i| {
                let p = 12 + i * 16;
                (data.range(p, 4).unwrap() == tag).then(|| data.u32(p + 8).unwrap())
            })
            .unwrap()
    }
    #[test]
    fn font_profile_accepts_simple_true_type_and_rejects_malformed_offsets() {
        let bytes = fixture();
        validate_true_type(&bytes).unwrap();
        for end in [0, 4, 11, 40, bytes.len() - 1] {
            assert!(validate_true_type(&bytes[..end]).is_err());
        }
        let mut bad = bytes.clone();
        w32(&mut bad, 20, usize::MAX);
        assert!(validate_true_type(&bad).is_err());
        let mut bad = bytes.clone();
        bad[..4].copy_from_slice(b"OTTO");
        assert!(validate_true_type(&bad).is_err());
        let mut bad = bytes.clone();
        let p = table_offset(&bad, b"head");
        w16(&mut bad, p + 18, 0);
        assert!(validate_true_type(&bad).is_err());
        let mut bad = bytes.clone();
        let p = table_offset(&bad, b"cmap");
        bad[p + 18 + 65] = 2;
        assert!(validate_true_type(&bad).is_err());
    }
    #[test]
    fn font_profile_rejects_glyph_flag_overruns_and_compound_cycles() {
        let bytes = fixture();
        let p = table_offset(&bytes, b"glyf");
        let mut bad = bytes.clone();
        bad[p + 14] = 9;
        bad[p + 15] = 20;
        assert!(validate_true_type(&bad).is_err());
        let mut bad = bytes.clone();
        w16(&mut bad, p, 65535);
        w16(&mut bad, p + 10, 3);
        w16(&mut bad, p + 12, 1);
        assert!(validate_true_type(&bad).unwrap_err().contains("cyclic"));
        let mut bad = bytes.clone();
        w16(&mut bad, p + 10, 0);
        bad[p + 14] = 0;
        assert!(validate_true_type(&bad).unwrap_err().contains("singleton"));
    }
    #[test]
    fn font_profile_checks_gpos_coverage_and_pair_offsets() {
        let mut bytes = vec![0; 46];
        w16(&mut bytes, 0, 1);
        w16(&mut bytes, 8, 10);
        w16(&mut bytes, 10, 1);
        w16(&mut bytes, 12, 4);
        w16(&mut bytes, 14, 2);
        w16(&mut bytes, 18, 1);
        w16(&mut bytes, 20, 8);
        w16(&mut bytes, 22, 1);
        w16(&mut bytes, 24, 12);
        w16(&mut bytes, 26, 4);
        w16(&mut bytes, 30, 1);
        w16(&mut bytes, 32, 18);
        w16(&mut bytes, 34, 1);
        w16(&mut bytes, 36, 1);
        w16(&mut bytes, 38, 1);
        w16(&mut bytes, 40, 1);
        w16(&mut bytes, 42, 0);
        w16(&mut bytes, 44, (-20i16) as u16 as usize);
        gpos(Data(&bytes), 2).unwrap();
        let mut bad = bytes.clone();
        w16(&mut bad, 38, 2);
        assert!(gpos(Data(&bad), 2).is_err());
        let mut bad = bytes.clone();
        w16(&mut bad, 32, 65535);
        assert!(gpos(Data(&bad), 2).is_err());
        let mut bad = bytes.clone();
        w16(&mut bad, 30, 0);
        assert!(gpos(Data(&bad), 2).is_err());
    }
    #[test]
    fn font_profile_bounds_empty_compound_expansion_and_geometry() {
        let mut glyphs = vec![Glyph::Simple(Shape {
            calls: 1,
            ..Shape::default()
        })];
        for child in 0..3 {
            glyphs.push(Glyph::Compound(
                (0..64)
                    .map(|_| Component {
                        glyph: child,
                        matrix: [1., 0., 0., 1., 0., 0.],
                    })
                    .collect(),
            ));
        }
        let mut colors = vec![0; glyphs.len()];
        let mut cache = vec![Shape::default(); glyphs.len()];
        assert_eq!(
            expand(2, &glyphs, &mut colors, &mut cache, 0, 1000)
                .unwrap()
                .calls,
            4161
        );
        assert!(expand(3, &glyphs, &mut colors, &mut cache, 0, 1000)
            .unwrap_err()
            .contains("work limit"));
        let glyphs = [
            Glyph::Simple(Shape {
                vertices: 3,
                calls: 1,
                x: 32.,
                y: 32.,
                depth: 0,
            }),
            Glyph::Compound(vec![Component {
                glyph: 0,
                matrix: [1., 0., 0., 1., 1000., 0.],
            }]),
        ];
        assert!(
            expand(1, &glyphs, &mut [0; 2], &mut [Shape::default(); 2], 0, 16)
                .unwrap_err()
                .contains("coordinate")
        );
    }
    #[test]
    fn font_profile_bounds_expanded_simple_outline_validation_work() {
        let font = fixture();
        let p = table_offset(&font, b"glyf");
        // The fixture has one contour and three points; charging their expanded
        // counts prevents repeated flags from multiplying work across a font.
        let mut budget = 9;
        glyph(Data(&font[p..p + 30]), 1000, 2, &mut budget).unwrap();
        assert_eq!(budget, 4);
        assert!(glyph(Data(&font[p..p + 30]), 1000, 2, &mut budget)
            .err()
            .unwrap()
            .contains("work limit"));
    }
    #[test]
    fn font_profile_checks_gpos_class_matrix_and_work_budget() {
        let mut bytes = vec![0; 66];
        w16(&mut bytes, 0, 1);
        w16(&mut bytes, 8, 10);
        w16(&mut bytes, 10, 1);
        w16(&mut bytes, 12, 4);
        w16(&mut bytes, 14, 2);
        w16(&mut bytes, 18, 1);
        w16(&mut bytes, 20, 8);
        // PairPos2 at22, matrix at38, coverage at46, classdef at52.
        w16(&mut bytes, 22, 2);
        w16(&mut bytes, 24, 24);
        w16(&mut bytes, 26, 4);
        w16(&mut bytes, 30, 30);
        w16(&mut bytes, 32, 30);
        w16(&mut bytes, 34, 2);
        w16(&mut bytes, 36, 2);
        w16(&mut bytes, 46, 1);
        w16(&mut bytes, 48, 1);
        w16(&mut bytes, 50, 1);
        w16(&mut bytes, 52, 1);
        w16(&mut bytes, 54, 0);
        w16(&mut bytes, 56, 2);
        w16(&mut bytes, 58, 0);
        w16(&mut bytes, 60, 1);
        gpos(Data(&bytes), 2).unwrap();
        let mut bad = bytes.clone();
        w16(&mut bad, 60, 2);
        assert!(gpos(Data(&bad), 2).unwrap_err().contains("class out"));
        let mut bad = bytes.clone();
        w16(&mut bad, 34, 65535);
        assert!(gpos(Data(&bad), 2).is_err());
        assert!(classes(Data(&bytes[52..]), 2, 2, &mut 1)
            .unwrap_err()
            .contains("work limit"));
    }
    #[test]
    fn font_profile_accepts_pinned_default_fonts_when_vendor_is_present() {
        let root =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.cache/vendor/lvgl/fonts");
        for name in [
            "DejaVuSans.ttf",
            "Montserrat-Medium.ttf",
            "Montserrat-Bold.ttf",
        ] {
            let path = root.join(name);
            if !path.exists() {
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            validate_true_type(&bytes).unwrap_or_else(|error| panic!("{name}: {error}"));
        }
    }
}
