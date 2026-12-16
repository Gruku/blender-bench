"""Reject severe coverage failures before spending GPU time on rendering or training."""


def check_coverage(plan):
    if plan.get("planner") != "coverage":
        return
    counts = plan.get("shortfall") or {}
    asked = counts.get("asked", 0)
    selected = counts.get("selected", asked) + (plan.get("extended") or {}).get("base_views", 0)
    domain = (plan.get("coverage") or {}).get("all") or {}
    # Small diagnostic plans and modest shortfalls are useful. A near-empty
    # pool or almost no multi-view observations in a production plan isn't.
    if asked < 32:
        return
    if selected < asked / 4 or (domain.get("n", 0) >= 100 and domain.get("seen_ge_k", 1) < 0.01
                                and domain.get("median_obs", 2) <= 1):
        raise ValueError(f"Collapsed splat coverage: {selected}/{asked} cameras, "
                         f"multi-view fraction {domain.get('seen_ge_k')}. Check enclosing geometry.")
