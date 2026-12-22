// SilicTS property name order. Project license not selected.
// Array indices come first in ascending order, then every other name in
// insertion order. Only indices need sorting, and most objects have none.
use super::values::array_index;

/// Insertion needs the fewest moves up to this length.
const SHORT: usize = 20;

/// Sort distinct items in place. Lists here are short, and the standard slice
/// sorts link about 4 KB for each element type. Heapsort bounds longer lists
/// to 2 n log2 n comparisons in any order.
pub(super) fn sort<T>(items: &mut [T], less: impl Fn(&T, &T) -> bool) {
    let count = items.len();
    if count <= SHORT {
        for end in 1..count {
            let mut at = end;
            while at > 0 && less(&items[at], &items[at - 1]) {
                items.swap(at, at - 1);
                at -= 1;
            }
        }
        return;
    }
    if items.windows(2).all(|pair| less(&pair[0], &pair[1])) {
        return;
    }
    // The first count / 2 passes build the heap, the others remove its maximum.
    for pass in (0..count + count / 2).rev() {
        let (mut root, len) = if pass >= count {
            (pass - count, count)
        } else {
            items.swap(0, pass);
            (0, pass)
        };
        loop {
            let mut child = 2 * root + 1;
            if child >= len {
                break;
            }
            if child + 1 < len && less(&items[child], &items[child + 1]) {
                child += 1;
            }
            if !less(&items[root], &items[child]) {
                break;
            }
            items.swap(root, child);
            root = child;
        }
    }
}

/// Copy the names of one object in property order. `limit` bounds their count.
/// The index list is the one word for each property that quota checks include.
pub(super) fn names<'a>(limit: usize, keys: impl Iterator<Item = &'a str> + Clone) -> Vec<String> {
    let mut indices = Vec::new();
    for index in keys.clone().filter_map(array_index) {
        if indices.is_empty() {
            indices.reserve_exact(limit);
        }
        indices.push(index);
    }
    sort(&mut indices, |a, b| a < b);
    // An index is always its own canonical decimal spelling.
    let mut names = Vec::with_capacity(limit);
    names.extend(indices.iter().map(usize::to_string));
    names.extend(keys.filter(|key| array_index(key).is_none()).map(str::to_owned));
    names
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// A fixed permutation of 0..count for each seed.
    fn shuffled(count: usize, mut seed: u32) -> Vec<usize> {
        let mut items: Vec<_> = (0..count).collect();
        for at in (1..count).rev() {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            items.swap(at, (seed >> 8) as usize % (at + 1));
        }
        items
    }

    #[test]
    fn every_length_and_order_sorts_within_the_comparison_bound() {
        for count in [0, 1, 2, 3, 19, 20, 21, 22, 64, 1000] {
            let sorted: Vec<_> = (0..count).collect();
            let organ: Vec<_> = (0..count).step_by(2).chain((0..count).skip(1).step_by(2).rev()).collect();
            let mut inputs = vec![sorted.clone(), sorted.iter().rev().copied().collect(), organ];
            inputs.extend((0..20).map(|seed| shuffled(count, seed)));
            for mut items in inputs {
                let used = Cell::new(0);
                sort(&mut items, |a, b| {
                    used.set(used.get() + 1);
                    a < b
                });
                assert_eq!(items, sorted);
                let bound = if count <= SHORT { count * count / 2 } else { 2 * count * (count.ilog2() as usize + 1) };
                assert!(used.get() <= bound, "{count}: {}", used.get());
            }
            let used = Cell::new(0);
            sort(&mut sorted.clone(), |a, b| {
                used.set(used.get() + 1);
                a < b
            });
            assert!(used.get() < count.max(1), "ordered lists take one pass");
        }
    }

    #[test]
    fn names_put_ascending_indices_before_insertion_order() {
        for count in [0, 1, 20, 21, 1000] {
            let indices = shuffled(count, 7);
            let mut keys = Vec::new();
            for index in &indices {
                keys.push(format!("n{index}"));
                keys.push(index.to_string());
            }
            let expected: Vec<_> = (0..count).map(|index| index.to_string())
                .chain(indices.iter().map(|index| format!("n{index}"))).collect();
            assert_eq!(names(keys.len(), keys.iter().map(String::as_str)), expected);
        }
        // Only canonical array indices sort. The largest one is 2^32 - 2.
        let keys = ["b", "4294967294", "4294967295", "01", "-1", "1.5", "10", "", "9", "a", "0", "+3"];
        assert_eq!(names(keys.len(), keys.into_iter()),
            ["0", "9", "10", "4294967294", "b", "4294967295", "01", "-1", "1.5", "", "a", "+3"]);
    }

    #[test]
    fn names_use_no_index_list_without_indices_and_never_grow_either_list() {
        let keys = ["z", "y", "x"];
        let names = names(8, keys.into_iter());
        assert_eq!((names.as_slice(), names.capacity()), (["z", "y", "x"].map(String::from).as_slice(), 8));
    }
}
