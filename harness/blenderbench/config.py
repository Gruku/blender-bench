import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from .capture import CaptureSettings


@dataclass(frozen=True)
class SplatSettings:
    """User intent: the one place the default splat settings live, so the final default (decided from a
    visual comparison) is a one-line change in config.toml [splat]. Every splat job, whether queued by hand
    or auto-chained after an eval, takes these unless its own params say otherwise.

    The field defaults below are only the fallback for a config.toml without a [splat] section
    (they mirror the committed [splat], chosen 2026-11-29); config.toml's [splat] is what is edited."""
    steps: int = 40000
    views: int = 400
    resolution: int = 1024
    hero_budget: float = 0.4          # coverage planner only
    # Turnaround ring (coverage planner, view_planner.Model.setup_ring): when the hero looks at a compact subject standing
    # apart in the open, ring_share of the views circle it, taken from the coverage share (hero_budget stays). Config
    # only, never a job param, so an older console never meets a param it does not know.
    turnaround_ring: bool = True
    ring_share: float = 0.3
    planner: str = "coverage"         # coverage | importance
    samples: int = 32                 # Cycles spp of the training views
    # Brush growth knobs; None = Brush's own default (flag not passed).
    growth_grad_threshold: float | None = 0.00003
    growth_select_fraction: float | None = 0.15
    growth_stop_iter: int | None = 20000
    # The in-place upgrade of a finished splat (splat-upgrade job, splat_upgrade.py): more views, more steps,
    # continuing the finished model. Growth reopens for upgrade_growth_steps after its last step (0 = stays closed).
    upgrade_views: int = 600
    upgrade_steps: int = 60000
    upgrade_growth_steps: int = 5000
    # Error-driven share of the views an upgrade adds (view_planner.choose_error_views): picked where the finished
    # splat is weakest, the coverage planner fills the rest. Probes: candidate views rendered low-res in Cycles and
    # compared with the splat (at most upgrade_error_probes, within upgrade_error_probe_minutes); 0 = cheap CPU score.
    upgrade_error_frac: float = 0.5
    upgrade_error_probes: int = 48
    upgrade_error_probe_minutes: float = 6.0
    # Operator-marked weak views (splat_anchors; the "Mark weak view" control): each anchor is a focus region the coverage planner
    # covers like the main cameras, together upgrade_anchor_frac of the views an upgrade adds (the operator's one direct feedback
    # signal, so most of them) and at most upgrade_anchor_views per anchor, taken before the error-driven and coverage shares.
    # No anchors = no effect.
    upgrade_anchor_frac: float = 0.65
    upgrade_anchor_views: int = 100
    # Kept training renders (for upgrades and re-training), over the total of all kept sets on a work root: up to
    # soft_gb nothing expires; above it sets unused for soft_hours go (LRU first); hard_gb is never exceeded
    # (splat.keep_dataset / sweep_kept).
    keep_renders_soft_gb: float = 30.0
    keep_renders_hard_gb: float = 60.0
    keep_renders_soft_hours: float = 72.0

    @property
    def ring_param(self) -> float:
        """The planner's ring option: the share, or 0 when the ring is off."""
        return self.ring_share if self.turnaround_ring else 0.0

    @classmethod
    def from_raw(cls, raw: dict) -> "SplatSettings":
        base = cls()
        unknown = sorted(set(raw) - set(base.__dict__))
        if unknown:
            raise ValueError(f"unknown [splat] keys in config: {', '.join(unknown)}")

        def num(key, kind):
            value = raw.get(key)
            return getattr(base, key) if value is None else kind(value)

        if not isinstance(raw.get("turnaround_ring", True), bool):
            raise ValueError("[splat] turnaround_ring must be true or false")
        ring_share, hero = num("ring_share", float), num("hero_budget", float)
        if not 0.0 <= ring_share <= 0.5:
            raise ValueError(f"[splat] ring_share must be between 0 and 0.5, got {ring_share}")
        if hero + ring_share > 0.85:  # the detail share (0.1) and some coverage must remain
            raise ValueError(f"[splat] hero_budget + ring_share must be at most 0.85, got {hero + ring_share:g}")
        planner = str(raw.get("planner", base.planner))
        if planner not in ("coverage", "importance"):
            raise ValueError(f"[splat] planner must be coverage or importance, got {planner!r}")
        return cls(
            steps=num("steps", int), views=num("views", int), resolution=num("resolution", int),
            hero_budget=num("hero_budget", float), planner=planner, samples=num("samples", int),
            turnaround_ring=bool(raw.get("turnaround_ring", base.turnaround_ring)), ring_share=num("ring_share", float),
            growth_grad_threshold=num("growth_grad_threshold", float),
            growth_select_fraction=num("growth_select_fraction", float),
            growth_stop_iter=num("growth_stop_iter", int),
            upgrade_views=num("upgrade_views", int), upgrade_steps=num("upgrade_steps", int),
            upgrade_growth_steps=num("upgrade_growth_steps", int),
            upgrade_error_frac=num("upgrade_error_frac", float), upgrade_error_probes=num("upgrade_error_probes", int),
            upgrade_error_probe_minutes=num("upgrade_error_probe_minutes", float),
            upgrade_anchor_frac=num("upgrade_anchor_frac", float), upgrade_anchor_views=num("upgrade_anchor_views", int),
            keep_renders_soft_gb=num("keep_renders_soft_gb", float),
            keep_renders_hard_gb=num("keep_renders_hard_gb", float),
            keep_renders_soft_hours=num("keep_renders_soft_hours", float))


@dataclass(frozen=True)
class Config:
    blender_exe: Path
    runs_root: Path
    tasks_root: Path
    mcp_command: list[str]
    tool_call_timeout_s: int
    launch_timeout_s: int
    capture: CaptureSettings
    splat: SplatSettings = field(default_factory=SplatSettings)


def _overlay(base: dict, override: dict) -> dict:
    """Override wins, one level deep so `[capture]` merges key-wise instead of
    being replaced wholesale — an override setting only `capture.resolution`
    must not drop the other capture defaults."""
    merged = dict(base)
    for key, value in override.items():
        current = merged.get(key)
        if isinstance(current, dict) and isinstance(value, dict):
            merged[key] = {**current, **value}
        else:
            merged[key] = value
    return merged


def load_config(path: Path) -> Config:
    raw = tomllib.loads(path.read_text(encoding="utf-8"))

    # Machine-specific overrides live alongside the committed config as
    # `<name>.local.toml` and are gitignored. Without this the committed
    # config.toml is the only thing read, so every machine with a different
    # Blender or MCP path has to dirty a tracked file to run at all — and that
    # edit eventually gets committed and breaks everyone else.
    local = path.with_name(f"{path.stem}.local{path.suffix}")
    if local.is_file():
        raw = _overlay(raw, tomllib.loads(local.read_text(encoding="utf-8")))

    base = path.parent

    def _resolve(p: str) -> Path:
        candidate = Path(p)
        return candidate if candidate.is_absolute() else (base / candidate).resolve()

    command = list(raw["mcp_command"])
    if command == ["@blender-lab"]:
        from .mcp_assets import BRIDGE
        command = [str(BRIDGE)]

    return Config(
        blender_exe=Path(raw["blender_exe"]),
        runs_root=_resolve(raw["runs_root"]),
        tasks_root=_resolve(raw["tasks_root"]),
        mcp_command=command,
        tool_call_timeout_s=int(raw["tool_call_timeout_s"]),
        launch_timeout_s=int(raw["launch_timeout_s"]),
        capture=CaptureSettings.from_raw(raw.get("capture", {})),
        splat=SplatSettings.from_raw(raw.get("splat", {})),
    )
