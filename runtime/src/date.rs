// uVM bounded UTC Date implementation. Project license not selected.
use super::{Result, Value};
pub(super) fn clip(value: f64) -> f64 {
    if value.is_finite() && value.abs() <= 8.64e15 {
        if value.trunc() == 0. {
            0.
        } else {
            value.trunc()
        }
    } else {
        f64::NAN
    }
}
fn days(y: i64, m: i64, d: i64) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = m + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468
}
fn civil(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + i64::from(m <= 2), m, d)
}
pub(super) fn iso(value: f64) -> Result<String> {
    if !value.is_finite() {
        return Err("Invalid time value".into());
    }
    let ms = value as i64;
    let (y, m, d) = civil(ms.div_euclid(86400000));
    let rem = ms.rem_euclid(86400000);
    let year = if (0..=9999).contains(&y) {
        format!("{y:04}")
    } else {
        format!("{y:+07}")
    };
    Ok(format!(
        "{year}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600000,
        rem / 60000 % 60,
        rem / 1000 % 60,
        rem % 1000
    ))
}
pub(super) fn get(value: f64, kind: usize) -> Result<Value> {
    if kind == 0 {
        return Ok(Value::Number(value));
    }
    if kind == 11 && !value.is_finite() {
        return Ok(Value::Null);
    }
    if kind == 1 || kind == 11 {
        return Ok(Value::String(iso(value)?.into()));
    }
    if !value.is_finite() {
        return Ok(Value::Number(f64::NAN));
    }
    let ms = value as i64;
    let (y, m, d) = civil(ms.div_euclid(86400000));
    let rem = ms.rem_euclid(86400000);
    Ok(Value::Number(match kind {
        2 => y,
        3 => m - 1,
        4 => d,
        5 => (ms.div_euclid(86400000) + 4).rem_euclid(7),
        6 => rem / 3600000,
        7 => rem / 60000 % 60,
        8 => rem / 1000 % 60,
        9 => rem % 1000,
        10 => 0,
        _ => return Err("invalid Date getter".into()),
    } as f64))
}
pub(super) fn utc(args: &[Value]) -> Result<f64> {
    if !(1..=7).contains(&args.len()) {
        return Err("Date.UTC requires 1 to 7 arguments".into());
    }
    let mut a = [0f64; 7];
    a[2] = 1.;
    for (i, v) in args.iter().enumerate() {
        a[i] = v.number()?;
        if !a[i].is_finite() {
            return Ok(f64::NAN);
        }
        a[i] = a[i].trunc();
    }
    if (0. ..=99.).contains(&a[0]) {
        a[0] += 1900.;
    }
    if a[0].abs() > 1e9 || a[1].abs() > 1e9 {
        return Ok(f64::NAN);
    }
    let y = a[0] as i64 + (a[1] as i64).div_euclid(12);
    let m = (a[1] as i64).rem_euclid(12) + 1;
    Ok(clip(
        days(y, m, 1) as f64 * 86400000.
            + (a[2] - 1.) * 86400000.
            + a[3] * 3600000.
            + a[4] * 60000.
            + a[5] * 1000.
            + a[6],
    ))
}
pub(super) fn parse(text: &str) -> f64 {
    fn inner(s: &str) -> Option<f64> {
        if !s.is_ascii() {
            return None;
        }
        let b = s.as_bytes();
        if b.len() < 10
            || b[4] != b'-'
            || b[7] != b'-'
            || !b[..4].iter().all(u8::is_ascii_digit)
            || !b[5..7].iter().all(u8::is_ascii_digit)
            || !b[8..10].iter().all(u8::is_ascii_digit)
        {
            return None;
        }
        let y = s[0..4].parse::<i64>().ok()?;
        let m = s[5..7].parse::<i64>().ok()?;
        let d = s[8..10].parse::<i64>().ok()?;
        if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
            return None;
        }
        let mut t = days(y, m, d) as f64 * 86400000.;
        if b.len() == 10 {
            return Some(t);
        }
        if b.len() < 20
            || b[10] != b'T'
            || b[13] != b':'
            || b[16] != b':'
            || ![11, 14, 17]
                .iter()
                .all(|i| b[*i..*i + 2].iter().all(u8::is_ascii_digit))
        {
            return None;
        }
        let h = s[11..13].parse::<i64>().ok()?;
        let min = s[14..16].parse::<i64>().ok()?;
        let sec = s[17..19].parse::<i64>().ok()?;
        if !(0..=23).contains(&h) || !(0..=59).contains(&min) || !(0..=59).contains(&sec) {
            return None;
        }
        t += (h * 3600 + min * 60 + sec) as f64 * 1000.;
        let mut at = 19;
        if b.get(at) == Some(&b'.') {
            at += 1;
            let start = at;
            while b.get(at).is_some_and(u8::is_ascii_digit) {
                at += 1;
            }
            if at == start {
                return None;
            }
            let mut milliseconds = 0;
            for i in 0..3 {
                milliseconds = milliseconds * 10
                    + if start + i < at {
                        (b[start + i] - b'0') as u32
                    } else {
                        0
                    };
            }
            t += milliseconds as f64;
        }
        if b.get(at) == Some(&b'Z') && at + 1 == b.len() {
            return Some(clip(t));
        }
        if at + 6 == b.len() && matches!(b[at], b'+' | b'-') && b[at + 3] == b':' {
            if !b[at + 1..at + 3].iter().all(u8::is_ascii_digit)
                || !b[at + 4..].iter().all(u8::is_ascii_digit)
            {
                return None;
            }
            let h = s[at + 1..at + 3].parse::<i64>().ok()?;
            let m = s[at + 4..].parse::<i64>().ok()?;
            if !(0..=23).contains(&h) || !(0..=59).contains(&m) {
                return None;
            }
            t -= if b[at] == b'+' { 1. } else { -1. } * (h * 60 + m) as f64 * 60000.;
            return Some(clip(t));
        }
        None
    }
    inner(text).unwrap_or(f64::NAN)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates() {
        assert_eq!(iso(0.).unwrap(), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(-1.).unwrap(), "1969-12-31T23:59:59.999Z");
        assert_eq!(parse("2024-02-29T12:34:56.123Z"), 1709210096123.);
        assert_eq!(
            iso(parse("2024-02-29T14:34:56.123+02:00")).unwrap(),
            "2024-02-29T12:34:56.123Z"
        );
        assert!(parse("no").is_nan());
    }
}
