// SilicTS production firmware checkpoint cadence. Project license not selected.
// Finalize only our own canonical charge sequences, after loop versioning.
// This runs on the build host. The checked IR and ABI are unchanged.
// Keep left = LIMIT - pending on every edge, including nested loops and
// variable-cost callees. An unrecognized counter use is a compiler error.
use std::fmt::Write;
use uvm_runtime::aot::MAX_CHECKPOINT_INSTRUCTIONS as LIMIT;

const UNKNOWN: &str = "unrecognized native instruction charge in countdown mode";

// Poll the control word in place. Zero means uvm_aot_checkpoint could only
// succeed. With no charges to settle, it would then change only the stored
// position, so the emitter never relies on a checkpoint for one: it stores the
// PC before any later helper that reads it. Any other value takes the unchanged
// helper, which reads the reasons itself, stores the site's PC and traps.
// Monotonic: never hoisted out of a loop.
fn poll(out: &mut String, call: &str) -> bool {
    let Some(site) = call.trim_start().strip_prefix("%checkpoint_")
        .and_then(|s| s.split_once(" = call i32 @uvm_aot_checkpoint(").map(|(site, _)| site))
    else { return false };
    writeln!(out, "  %control_{site} = load atomic i32, ptr %control monotonic, align 4
  %attention_{site} = icmp ne i32 %control_{site}, 0
  br i1 %attention_{site}, label %attend_{site}, label %after_checkpoint_{site}, !prof !4
attend_{site}:").unwrap();
    true
}

fn terminal(out: &mut String, line: &str, polled: bool) -> Result<(), String> {
    if line.trim_start().starts_with("call void @uvm_aot_account(") {
        return Ok(());
    }
    if ["checkpoint", "return_counted", "return_scalar_counted"]
        .iter()
        .any(|name| line.contains(&format!(" = call i32 @uvm_aot_{name}(")))
    {
        let (call, _) = line
            .strip_suffix(')')
            .and_then(|s| s.rsplit_once(", i32 "))
            .ok_or(UNKNOWN)?;
        if polled { poll(out, call); }
        writeln!(out, "{call}, i32 0)").unwrap();
        return Ok(());
    }
    Err(UNKNOWN.into())
}

/// A body that hands its charges to a native caller has none.
fn settled<'a>(out: &mut String, line: &str, mut next: impl FnMut() -> Option<&'a str>) -> Result<(), String> {
    let (result, charge) = line.trim_start().split_once(" = shl i32 ").ok_or(UNKNOWN)?;
    if !charge.ends_with(", 8") { return Err(UNKNOWN.into()); }
    let name = result.strip_prefix('%').ok_or(UNKNOWN)?;
    // A managed result stays in its register. The status says so. A copied
    // loop has its suffix behind both names.
    let marked = format!("%slot_{name}");
    let mut end = next();
    let slot = end.is_some_and(|line| line == format!("  {marked} = or i32 {result}, {}", uvm_runtime::aot::RETURN_SLOT));
    if slot { end = next(); }
    let (result, status) = if slot { (marked.as_str(), uvm_runtime::aot::RETURN_SLOT) } else { (result, 0) };
    if end != Some(&format!("  ret i32 {result}")) { return Err(UNKNOWN.into()); }
    writeln!(out, "  ret i32 {status}").unwrap();
    Ok(())
}

pub(super) fn lower(ir: &str) -> Result<String, String> {
    let mut out = String::with_capacity(ir.len());
    let mut lines = ir.lines();
    let mut marked = false;
    let mut stores = 0;
    // Only a function that entered through its own Invocation can poll.
    let published = ir.contains("\n%uvm_invocation = type ");
    let mut polled = false;
    while let Some(line) = lines.next() {
        if !marked && line.starts_with("define ") {
            out.push_str("; SilicTS checkpoint cadence: countdown\n");
            marked = true;
        }
        if line == "declare void @uvm_aot_account(ptr, i32)" {
            continue;
        }
        polled &= !line.starts_with("define ");
        if published && line.starts_with("  %position_pc = getelementptr ") {
            polled = true;
            writeln!(out, "{line}
  %control_at = getelementptr inbounds %uvm_invocation, ptr %position, i32 0, i32 4
  %control = load ptr, ptr %control_at").unwrap();
            continue;
        }
        if let Some(load) = line.trim_start().strip_suffix(" = load i32, ptr %pending") {
            let next = lines.next().ok_or(UNKNOWN)?;
            if let Some((result, add)) = next.trim_start().split_once(" = add i32 ") {
                let (input, delta) = add.split_once(", ").ok_or(UNKNOWN)?;
                let store = lines.next().ok_or(UNKNOWN)?;
                if input != load
                    || store.trim_start() != format!("store i32 {result}, ptr %pending")
                {
                    return Err(UNKNOWN.into());
                }
                writeln!(out, "  {load} = load i32, ptr %left\n  {result} = sub i32 {load}, {delta}\n  store i32 {result}, ptr %left").unwrap();
            } else if let Some((test, cmp)) = next.trim_start().split_once(" = icmp ugt i32 ") {
                let (input, limit) = cmp.split_once(", ").ok_or(UNKNOWN)?;
                if input != load {
                    return Err(UNKNOWN.into());
                }
                let run = LIMIT
                    .checked_sub(limit.parse().map_err(|_| UNKNOWN)?)
                    .ok_or(UNKNOWN)?;
                writeln!(
                    out,
                    "  {load} = load i32, ptr %left\n  {test} = icmp ult i32 {load}, {run}"
                )
                .unwrap();
            } else if let Some((room, input)) = next.trim_start().split_once(" = sub i32 ")
                .and_then(|(room, sub)| Some((room, sub.strip_suffix(&format!(", {load}"))?)))
            {
                // A strip's room below its check threshold.
                let rest = LIMIT.checked_sub(input.parse().map_err(|_| UNKNOWN)?).ok_or(UNKNOWN)?;
                writeln!(out, "  {load} = load i32, ptr %left\n  {room} = sub i32 {load}, {rest}").unwrap();
            } else if next.starts_with("  %settled_") && next.ends_with(&format!(" = shl i32 {load}, 8")) {
                settled(&mut out, next, || lines.next())?;
            } else {
                // Only the accounting readers can discard the preceding load.
                if !next.ends_with(&format!(", i32 {load})")) {
                    return Err(UNKNOWN.into());
                }
                terminal(&mut out, next, polled)?;
            }
            continue;
        }
        if line.starts_with("  %settled_") {
            settled(&mut out, line, || lines.next())?;
            continue;
        }
        // The adapter of a list callback has its own counter, which starts at
        // zero. The kernel counts down from there. Report a positive charge.
        if let Some(charge) = line.trim_start().strip_suffix(" = load i32, ptr %callback_work") {
            writeln!(out, "  %callback_left = load i32, ptr %callback_work\n  {charge} = sub i32 0, %callback_left").unwrap();
            continue;
        }
        if let Some(charge) = line
            .trim_start()
            .strip_prefix("store i32 ")
            .and_then(|s| s.strip_suffix(", ptr %pending"))
        {
            // Counter resets, prologue traps and variable-cost inlined arms.
            if charge.starts_with('%') {
                writeln!(out, "  %initial_left_{stores} = sub i32 {LIMIT}, {charge}\n  store i32 %initial_left_{stores}, ptr %left").unwrap();
                stores += 1;
            } else {
                let left = LIMIT
                    .checked_sub(charge.parse().map_err(|_| UNKNOWN)?)
                    .ok_or(UNKNOWN)?;
                writeln!(out, "  store i32 {left}, ptr %left").unwrap();
            }
            continue;
        }
        if line.contains("call ")
            && (line.contains("@uvm_aot_account(")
                || line.contains("@uvm_aot_return_counted(")
                || line.contains("@uvm_aot_return_scalar_counted(")
                || line.contains("@uvm_aot_checkpoint("))
        {
            terminal(&mut out, line, polled)?;
            continue;
        }
        if line == "  %pending = alloca i32" {
            out.push_str("  %left = alloca i32\n");
        } else if line.contains("ptr %pending") {
            // Branching scalar kernels share their caller's one counter.
            if !(line.starts_with("define ") || line.contains(" = call "))
                || !line.contains("ptr %pending)")
            {
                return Err(UNKNOWN.into());
            }
            writeln!(out, "{}", line.replace("ptr %pending)", "ptr %left)")).unwrap();
        } else {
            writeln!(out, "{line}").unwrap();
        }
    }
    if !marked || out.contains("@uvm_aot_account(") || out.len() > uvm_aot::MAX_LLVM_BYTES {
        return Err(UNKNOWN.into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn charges_one_counter_and_settles_zero_at_existing_boundaries() {
        let out = lower(
            "define i32 @fn(ptr %ctx) {
  %pending = alloca i32
  store i32 0, ptr %pending
  %old = load i32, ptr %pending
  %sum = add i32 %old, %cost
  store i32 %sum, ptr %pending
  %before = load i32, ptr %pending
  %check = icmp ugt i32 %before, 219
  %charged = load i32, ptr %pending
  %status = call i32 @uvm_aot_checkpoint(ptr %ctx, i32 1, i32 45, i32 %charged)
  store i32 0, ptr %pending
  %p = load i32, ptr %pending
  call void @uvm_aot_account(ptr %ctx, i32 %p)
  %r = call i32 @uvm_aot_return_scalar_counted(ptr %ctx, i32 11, i64 3, i32 30)
}",
        )
        .unwrap();
        assert_eq!(out.matches("%left = alloca i32").count(), 1);
        assert_eq!(out.matches("store i32 256, ptr %left").count(), 2);
        assert!(out.contains("sub i32 %old, %cost"));
        assert!(out.contains("icmp ult i32 %before, 37"));
        assert!(out.contains("i32 45, i32 0)"));
        assert!(out.contains("i64 3, i32 0)"));
        assert!(!out.contains("pending") && !out.contains("uvm_aot_account"));
    }

    #[test]
    fn a_native_return_carries_no_charge() {
        let body = |shift: &str, ret: &str| format!("define internal i32 @fn(ptr %ctx) {{
  %charged_4 = load i32, ptr %pending
  %settled_4 = shl i32 %charged_4, {shift}
  ret i32 {ret}
}}");
        let out = lower(&body("8", "%settled_4")).unwrap();
        assert!(out.contains("(ptr %ctx) {\n  ret i32 0\n}"));
        for (shift, ret) in [("7", "%settled_4"), ("8", "%charged_4"), ("8", "0")] {
            assert!(lower(&body(shift, ret)).is_err());
        }
        // The copy of a loop adds the same suffix to every name.
        for copy in ["", ".i"] {
            let slot = |name: &str, status: &str, ret: &str| lower(&format!("define internal i32 @fn(ptr %ctx) {{
  %charged_4{copy} = load i32, ptr %pending
  %settled_4{copy} = shl i32 %charged_4{copy}, 8
  %{name} = or i32 %settled_4{copy}, {status}
  ret i32 %{ret}
}}"));
            let name = format!("slot_settled_4{copy}");
            assert!(slot(&name, "64", &name).unwrap().contains("(ptr %ctx) {\n  ret i32 64\n}"));
            assert!(slot(&name, "65", &name).is_err() && slot(&name, "64", &format!("settled_4{copy}")).is_err());
            for other in ["slot_settled_4.s", "slot_settled_5", "other"] {
                assert!(slot(other, "64", other).is_err());
            }
        }
        // A region of merged calls knows its charge without the counter.
        let merged = |ret: &str| lower(&format!("define internal i32 @fn(ptr %ctx) {{
  %total = add i32 %cost, 1
  %settled_joined_return = shl i32 %total, 8
  ret i32 {ret}
}}"));
        assert!(merged("%settled_joined_return").unwrap().ends_with("%cost, 1\n  ret i32 0\n}\n"));
        assert!(merged("%total").is_err());
        // The value of a scalar kernel is no charge.
        let kernel = "define internal i32 @kernel(i32 %total) {\n  %value = shl i32 %total, 8\n  ret i32 %value\n}";
        assert!(lower(kernel).is_ok_and(|out| out.contains("ret i32 %value")));
    }

    #[test]
    fn a_strip_measures_its_room_from_the_countdown() {
        let out = lower("define i32 @fn(ptr %ctx) {
  %old = load i32, ptr %pending
  %room = sub i32 247, %old
}").unwrap();
        assert!(out.contains("  %old = load i32, ptr %left\n  %room = sub i32 %old, 9\n"));
        for (pending, room) in [(0, 247), (17, 230), (250, -3)] {
            assert_eq!(LIMIT as i32 - pending - 9, room);
        }
        for bad in ["sub i32 %old, 247", "sub i32 257, %old", "sub i32 247, %new"] {
            assert!(lower(&format!("define i32 @fn() {{\n  %old = load i32, ptr %pending\n  %room = {bad}\n}}")).is_err());
        }
    }

    #[test]
    fn a_checkpoint_polls_the_control_word_before_the_helper() {
        let body = |position: &str| {
            format!(
                "; SilicTS
%uvm_invocation = type {{ i32, i32, ptr, i32, ptr, i32, ptr, ptr, ptr, ptr }}
define i32 @fn(ptr %ctx) {{
{position}
  %pending_group_6 = load i32, ptr %pending
  %checkpoint_group_6 = call i32 @uvm_aot_checkpoint(ptr %ctx, i32 1, i32 45, i32 %pending_group_6)
}}"
            )
        };
        let polled = lower(&body(
            "  %position_pc = getelementptr inbounds i8, ptr %position, i32 4",
        ))
        .unwrap();
        assert_eq!(polled.matches("load ptr, ptr %control_at").count(), 1);
        let call = polled.find("call i32 @uvm_aot_checkpoint(").unwrap();
        let gate = "load atomic i32, ptr %control monotonic, align 4
  %attention_group_6 = icmp ne i32 %control_group_6, 0
  br i1 %attention_group_6, label %attend_group_6, label %after_checkpoint_group_6, !prof !4
attend_group_6:
";
        assert_eq!(polled.find(gate).unwrap() + gate.len(), polled[..call].rfind("  %").unwrap());
        assert!(polled.contains("i32 1, i32 45, i32 0)"));
        // A body without its Invocation keeps the direct call.
        let direct = lower(&body("")).unwrap();
        assert!(!direct.contains("monotonic") && direct.contains("i32 45, i32 0)"));
    }

    #[test]
    fn nested_and_branching_work_reaches_the_same_checkpoint() {
        for run in 0..=LIMIT {
            for pending in 0..=LIMIT {
                assert_eq!(pending > LIMIT - run, LIMIT - pending < run);
            }
        }
        let out = lower(
            "define double @kernel(ptr %pending) {\n  %r = call double @inner(ptr %pending)\n}",
        )
        .unwrap();
        assert_eq!(out.matches("ptr %left)").count(), 2);
        for bad in [
            "  store i32 257, ptr %pending",
            "  %a = load i32, ptr %pending\n  %b = add i32 %a, 1\n  store i32 %c, ptr %pending",
            "  %a = load i32, ptr %pending\n  %b = xor i32 %a, 4",
        ] {
            assert!(lower(&format!("define i32 @fn() {{\n{bad}\n}}")).is_err());
        }
    }
}
