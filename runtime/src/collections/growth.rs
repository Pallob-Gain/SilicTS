// SilicTS bounded entry growth on the platform heap. Project license not selected.
use super::{entry_capacity, Result, INDEX_AT, MAX_ENTRIES};

const GROWTH_BYTES: usize = 32 * 1024;
// A reservation this small cannot move the free-memory floor. Skip the
// platform query: a refused allocation still retries the charged rows.
const UNQUERIED_BYTES: usize = 256;

// Independent of the quota. A failed speculative reservation must never
// make an insertion fail if the normal or exact allocation still fits.
fn target(physical: usize, charged: usize, hint: usize, entry: usize) -> usize {
    let batch = (GROWTH_BYTES / entry) & !7;
    let growth = match physical {
        0 => hint.min(batch),
        1 => INDEX_AT,
        n if n * 2 <= batch => n * 2,
        n => n + (n / 2).min(batch),
    };
    entry_capacity(growth.max(charged)).min(MAX_ENTRIES)
}

#[cfg(target_os = "espidf")]
fn headroom(bytes: usize, spare: usize) -> bool {
    extern "C" { fn uvm_table_reserve_ok(bytes: usize, spare: usize) -> bool; }
    // SAFETY: read-only platform query, passing two byte counts by value.
    unsafe { uvm_table_reserve_ok(bytes, spare) }
}

#[cfg(not(target_os = "espidf"))]
fn headroom(_: usize, _: usize) -> bool { true }

#[inline]
pub(super) fn reserve<T>(rows: &mut Vec<T>, charged: usize, minimum: usize, hint: usize) -> Result<()> {
    if charged > rows.capacity() { grow(rows, charged, minimum, hint)?; }
    Ok(())
}

#[inline(never)]
fn grow<T>(rows: &mut Vec<T>, charged: usize, minimum: usize, hint: usize) -> Result<()> {
    let size = std::mem::size_of::<T>();
    let desired = target(rows.capacity(), charged, hint, size);
    let spare = desired > charged
        && (desired * size <= UNQUERIED_BYTES || headroom(desired * size, (desired - charged) * size));
    reserve_rows(charged, minimum, desired, spare, |capacity| {
        rows.try_reserve_exact(capacity - rows.len()).is_ok()
    })
}

// Only the slow growth path reaches here. Never retry the same allocation
// twice when the caller has already reduced the charge to one exact row.
#[inline]
fn reserve_rows(charged: usize, minimum: usize, desired: usize, spare: bool,
    mut try_rows: impl FnMut(usize) -> bool) -> Result<()> {
    if (spare && try_rows(desired)) || try_rows(charged) || (minimum < charged && try_rows(minimum)) {
        Ok(())
    } else {
        Err("Map/Set entry allocation failed".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spare_capacity_never_blocks_an_affordable_insert() {
        for (headroom, charged, limit, expected) in [
            (true, 24, 32, &[32][..]),
            (true, 24, 24, &[32, 24]),
            (true, 24, 17, &[32, 24, 17]),
            (false, 24, 17, &[24, 17]),
            (false, 17, 16, &[17]),
            (true, 17, 16, &[32, 17]),
        ] {
            let mut attempts = Vec::new();
            let result = reserve_rows(charged, 17, 32, headroom, |n| {
                attempts.push(n);
                n <= limit
            });
            assert_eq!(result.is_ok(), limit >= 17);
            assert_eq!(attempts, expected);
        }
    }

    #[test]
    fn geometric_physical_rows_are_bounded_and_independent_of_the_charge() {
        assert_eq!(target(0, 1, 0, 16), 1);
        assert_eq!(target(1, 2, 0, 16), 8);
        assert_eq!(target(16, 24, 0, 16), 32);
        assert_eq!(target(0, 1, 1024, 16), 1024);
        assert_eq!(target(0, 1, 65535, 16), 2048);
        assert_eq!(target(1024, 1032, 0, 16), 2048);
        assert_eq!(target(2048, 2056, 0, 16), 3072);
        assert_eq!(target(8192, 8200, 0, 16), 10240);
        assert_eq!(target(MAX_ENTRIES - 8, MAX_ENTRIES, 0, 16), MAX_ENTRIES);
    }
}
