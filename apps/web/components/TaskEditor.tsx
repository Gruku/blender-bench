"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import Markdown from "@/components/Markdown";
import AnimateVariantEditor, { animateNeedsJudgement, type VariantChange } from "@/components/AnimateVariantEditor";
import type { AnimateDraft, AnimateInfo } from "@/lib/variantEdit";
import { DEV_WRITE_HEADERS } from "@/lib/devWriteHeader";
import {
  composePrompt,
  type PromptBlock,
  type TaskBlockRef,
  type BlockPosition,
  TASK_STATUSES,
  type TaskStatus,
} from "@/lib/promptCompose";

export type EditorTask = {
  id: string;
  title: string;
  category: string;
  difficulty: number;
  capture: string;
  status: TaskStatus;
  prompt: string;
  promptVersion: string;
  blocks: TaskBlockRef[];
  suite: string;
  /** creative suite grouping (oneliner | spec | open); "" = unsorted. */
  brief: string;
  /** pipeline suite grouping (references | animation | nodes | hygiene); "" = unsorted. */
  skill: string;
  /** declared first view ("2d" | "3d"); "" = auto (resolved from category/capture). */
  default_view: string;
  /** what the task hands in ("scene" | "glb"); "" = scene (the default). A scene opens on its splat under AUTO. */
  deliverable: string;
};

/** Plan slot this task came from (tasks/_plan.yaml): guidance + required inputs. */
export type EditorSlot = { title: string; pitch: string; inputs: string[]; voterView: string };
export type EditorAsset = { name: string; path: string; kind: "image" | "blend"; bytes: number; linked: boolean; start: boolean };

type EditorPromptVersion = { version: string; prompt: string; latest: boolean };

const CATEGORIES = ["scene", "modeling", "lighting", "animation", "other"];
// Must stay in sync with the CAPTURES the dev API accepts (app/api/dev/tasks/route.ts).
const CAPTURES = ["stills", "video", "geonodes"];
const SUITES = ["creative", "pipeline"];
const BRIEFS = ["oneliner", "spec", "open"];
const SKILLS = ["references", "animation", "nodes", "hygiene"];
const ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;

/** Reference images + start .blend uploads, with the slot's required-inputs checklist. */
function InputAssets({
  taskId,
  isNew,
  slot,
  initial,
}: {
  taskId: string;
  isNew: boolean;
  slot: EditorSlot | null;
  initial: EditorAsset[];
}) {
  const [assets, setAssets] = useState<EditorAsset[]>(initial);
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const linked = assets.filter((a) => a.linked);

  async function upload(files: FileList | null) {
    if (!files || busy) return;
    setBusy(true);
    setMsg(null);
    for (const file of Array.from(files)) {
      const form = new FormData();
      form.set("id", taskId);
      form.set("file", file);
      try {
        const res = await fetch("/api/dev/tasks/assets", { method: "POST", headers: DEV_WRITE_HEADERS, body: form });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) {
          setMsg(`${file.name}: ${j.error ?? "upload failed"}`);
          break;
        }
        setAssets(j.assets);
        setMsg(`uploaded ${j.asset.name} ✓`);
      } catch {
        setMsg("network error");
        break;
      }
    }
    setBusy(false);
  }

  async function act(file: string, action: "link" | "unlink" | "start" | "clear-start") {
    setMsg(null);
    const res = await fetch("/api/dev/tasks/assets", {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...DEV_WRITE_HEADERS },
      body: JSON.stringify({ id: taskId, file, action }),
    });
    const j = await res.json().catch(() => ({}));
    if (res.ok) setAssets(j.assets);
    else setMsg(j.error ?? "update failed");
  }

  const checklist = slot && slot.inputs.length > 0 && (
    <div>
      <div className="dev-blocks-hd">
        INPUTS NEEDED — {linked.length} file{linked.length === 1 ? "" : "s"} attached
      </div>
      <ul className="dev-checklist">
        {slot.inputs.map((item) => (
          <li key={item}>
            <label>
              <input
                type="checkbox"
                checked={!!ticked[item]}
                onChange={(e) => setTicked((s) => ({ ...s, [item]: e.target.checked }))}
              />{" "}
              {item}
            </label>
          </li>
        ))}
      </ul>
    </div>
  );

  return (
    <div className="dev-assets">
      <div className="dev-assets-body">
        <div>
          <div className="dev-blocks-hd">REFERENCES &amp; START .BLEND — tasks/_assets/{taskId || "<id>"}/</div>
          {isNew ? (
            <div className="hint">Save the task first, then upload images (png/jpg/webp) and .blend files here.</div>
          ) : (
            <>
              <input
                type="file"
                multiple
                disabled={busy}
                accept=".png,.jpg,.jpeg,.webp,.blend"
                onChange={(e) => {
                  void upload(e.target.files);
                  e.target.value = "";
                }}
              />
              {msg && <div className="hint">{msg}</div>}
              <div className="dev-asset-grid">
                {assets.map((a) => (
                  <div key={a.name} className={`dev-asset${a.start ? " start" : ""}${a.linked ? "" : " unlinked"}`}>
                    {a.kind === "image" ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={`/api/dev/tasks/assets?id=${encodeURIComponent(taskId)}&file=${encodeURIComponent(a.name)}`} alt={a.name} />
                    ) : (
                      <div className="blend-icon">.BLEND</div>
                    )}
                    <div className="dev-asset-name">
                      {a.name} · {(a.bytes / 1024).toFixed(0)} KB
                      {a.start ? " · START" : ""}
                      {a.linked ? "" : " · not linked"}
                    </div>
                    <div className="dev-asset-actions">
                      {a.kind === "blend" && !a.start && <button onClick={() => act(a.name, "start")}>set start</button>}
                      {a.start && <button onClick={() => act(a.name, "clear-start")}>clear start</button>}
                      {a.linked ? (
                        <button onClick={() => act(a.name, "unlink")}>unlink</button>
                      ) : (
                        <button onClick={() => act(a.name, "link")}>link</button>
                      )}
                    </div>
                  </div>
                ))}
                {assets.length === 0 && <div className="hint">No files yet.</div>}
              </div>
              <div className="hint">Unlinking only edits the frontmatter; files stay on disk.</div>
            </>
          )}
        </div>
        {checklist}
      </div>
    </div>
  );
}

export default function TaskEditor({
  initial,
  isNew,
  availableBlocks,
  versions,
  slot,
  assets,
  animate = null,
}: {
  animate?: AnimateInfo | null;
  initial: EditorTask;
  isNew: boolean;
  availableBlocks: PromptBlock[];
  versions: EditorPromptVersion[];
  slot: EditorSlot | null;
  assets: EditorAsset[];
}) {
  const router = useRouter();
  const [t, setT] = useState<EditorTask>(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState(initial.promptVersion);
  const [animateDraft, setAnimateDraft] = useState<AnimateDraft>(animate?.saved ?? { enabled: true, hint: "", frames: "" });
  const [variantChange, setVariantChange] = useState<VariantChange>("");
  // A title or hint/frames edit that changes the animated version's brief must be judged before it can be saved.
  const variantDirty = animateNeedsJudgement(animate, t.title, animateDraft);
  const needsVariantJudgement = variantDirty && !variantChange;

  const latestVersion = versions.find((version) => version.latest)?.version ?? initial.promptVersion;
  const nextVersion = `v${Number(latestVersion.replace(/^v/, "")) + 1}`;

  const idValid = ID_RE.test(t.id);
  const set = <K extends keyof EditorTask>(k: K, v: EditorTask[K]) => setT((s) => ({ ...s, [k]: v }));

  const refOf = (id: string) => t.blocks.find((b) => b.id === id);
  const toggleBlock = (block: PromptBlock) =>
    setT((s) =>
      refOf(block.id)
        ? { ...s, blocks: s.blocks.filter((b) => b.id !== block.id) }
        : { ...s, blocks: [...s.blocks, { id: block.id, position: block.defaultPosition }] },
    );
  const setPos = (id: string, position: BlockPosition) =>
    setT((s) => ({ ...s, blocks: s.blocks.map((b) => (b.id === id ? { ...b, position } : b)) }));
  const selectVersion = (version: string) => {
    const selected = versions.find((item) => item.version === version);
    if (!selected) return;
    setSelectedVersion(version);
    setT((current) => ({ ...current, prompt: selected.prompt }));
    setMsg(null);
  };

  const { segments } = composePrompt(
    { id: t.id, title: t.title, category: t.category, difficulty: t.difficulty, capture: t.capture, prompt: t.prompt, blocks: t.blocks },
    availableBlocks,
  );

  // Prompt text or blocks differ from the latest saved version: saving mints a new version, and the
  // operator must judge it BREAKING or COMPATIBLE (no default). Mirrors the server's promptContentChanged.
  const blockKey = (blocks: TaskBlockRef[]) => blocks.map((b) => `${b.id}@${b.position ?? ""}`).join(",");
  const promptDirty =
    !isNew && (t.prompt.trim() !== initial.prompt.trim() || blockKey(t.blocks) !== blockKey(initial.blocks));

  async function save(promptChange?: "breaking" | "compatible") {
    if (!idValid || busy) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/dev/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...DEV_WRITE_HEADERS },
        body: JSON.stringify({
          ...t,
          base_prompt_version: latestVersion,
          ...(promptChange ? { prompt_change: promptChange } : {}),
          ...(animate && !animate.reason ? { animate_hint: animateDraft.hint, animate_frames: animateDraft.frames, animate_enabled: animateDraft.enabled } : {}),
          ...(variantDirty && variantChange ? { variant_change: variantChange } : {}),
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMsg(j.error ?? "save failed");
        return;
      }
      setMsg(`saved ${j.prompt_version ?? t.promptVersion} ✓`);
      router.push(`/dev/tasks/${t.id}`);
      router.refresh();
    } catch {
      setMsg("network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dev-editor">
      <div className="dev-fields">
        <label>
          <span>id</span>
          <input
            value={t.id}
            readOnly={!isNew}
            onChange={(e) => set("id", e.target.value)}
            placeholder="lowercase-slug"
            aria-invalid={!idValid}
          />
        </label>
        <label>
          <span>title</span>
          <input value={t.title} onChange={(e) => set("title", e.target.value)} />
        </label>
        <label>
          <span>category</span>
          <select value={t.category} onChange={(e) => set("category", e.target.value)}>
            {!CATEGORIES.includes(t.category) && <option value={t.category}>{t.category || "—"}</option>}
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>suite</span>
          <select value={t.suite} onChange={(e) => set("suite", e.target.value)}>
            {SUITES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        {t.suite === "pipeline" ? (
          <label>
            <span>skill</span>
            <select value={t.skill} onChange={(e) => set("skill", e.target.value)}>
              <option value="">— unsorted —</option>
              {SKILLS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label>
            <span>brief style</span>
            <select value={t.brief} onChange={(e) => set("brief", e.target.value)}>
              <option value="">— unsorted —</option>
              {BRIEFS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          <span>default view</span>
          <select value={t.default_view} onChange={(e) => set("default_view", e.target.value)}>
            <option value="">auto (from category/capture)</option>
            <option value="3d">3d viewer first</option>
            <option value="2d">2d render first</option>
            {t.default_view && !["2d", "3d"].includes(t.default_view) && (
              <option value={t.default_view}>invalid: {t.default_view} (pick 2d, 3d or auto)</option>
            )}
          </select>
        </label>
        <label>
          <span>deliverable</span>
          <select value={t.deliverable} onChange={(e) => set("deliverable", e.target.value)}>
            <option value="">scene (default): AUTO opens the splat</option>
            <option value="scene">scene: AUTO opens the splat</option>
            <option value="glb">game-ready GLB: AUTO opens the GLB 3D view</option>
            {t.deliverable && !["scene", "glb"].includes(t.deliverable) && (
              <option value={t.deliverable}>invalid: {t.deliverable} (pick scene, glb or default)</option>
            )}
          </select>
        </label>
        <label>
          <span>difficulty</span>
          <select value={t.difficulty} onChange={(e) => set("difficulty", Number(e.target.value))}>
            {[1, 2, 3, 4, 5].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>status</span>
          <select value={t.status} onChange={(e) => set("status", e.target.value as TaskStatus)}>
            {TASK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>capture</span>
          <select value={t.capture} onChange={(e) => set("capture", e.target.value)}>
            {CAPTURES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>prompt version</span>
          {isNew ? (
            <input value="v1 (new)" readOnly />
          ) : (
            <select value={selectedVersion} onChange={(e) => selectVersion(e.target.value)}>
              {versions.map((version) => (
                <option key={version.version} value={version.version}>
                  {version.version}{version.latest ? " — latest" : " — history"}
                </option>
              ))}
            </select>
          )}
        </label>
      </div>

      {!isNew && (
        <div className="ted-warn">
          Viewing {selectedVersion}. Changing the prompt or blocks creates {nextVersion} (you will judge it breaking or compatible); existing prompt versions remain immutable.
        </div>
      )}

      {availableBlocks.length > 0 && (
        <div className="dev-blocks">
          <div className="dev-blocks-hd">BLOCKS</div>
          {availableBlocks.map((block) => {
            const ref = refOf(block.id);
            const global = block.scope === "all";
            const enabled = global || ref !== undefined;
            const pos = global ? block.defaultPosition : ref?.position ?? block.defaultPosition;
            return (
              <div key={block.id} className="dev-block-row">
                <label className="dev-block-name">
                  <input type="checkbox" checked={enabled} disabled={global} onChange={() => toggleBlock(block)} />{" "}
                  <b>{block.id}@{block.version}</b> <span className="dev-block-title">{block.title}{global ? " · global" : ""}</span>
                </label>
                {enabled && (
                  <span className="dev-radio">
                    <label>
                      <input
                        type="radio"
                        name={`pos-${block.id}`}
                        checked={pos === "start"}
                        disabled={global}
                        onChange={() => setPos(block.id, "start")}
                      />{" "}
                      start
                    </label>
                    <label>
                      <input
                        type="radio"
                        name={`pos-${block.id}`}
                        checked={pos === "end"}
                        disabled={global}
                        onChange={() => setPos(block.id, "end")}
                      />{" "}
                      end
                    </label>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {slot && (
        <div className="dev-guide">
          <b>PLANNED SLOT — {slot.title}</b>
          <div>{slot.pitch}</div>
          <div>Voters see: {slot.voterView}</div>
        </div>
      )}

      <InputAssets taskId={t.id} isNew={isNew} slot={slot} initial={assets} />

      <div className="dev-split">
        <div className="dev-pane">
          <div className="ted-title">SOURCE — {t.id || "new"}@{selectedVersion} (body)</div>
          <textarea
            className="dev-src"
            value={t.prompt}
            onChange={(e) => set("prompt", e.target.value)}
            spellCheck={false}
            placeholder="Write the task prompt body in markdown…"
          />
        </div>
        <div className="dev-pane">
          <div className="ted-title">PREVIEW — composed prompt</div>
          <div className="ted-body dev-preview">
            {segments.map((seg, i) => {
              if (seg.kind === "warning") {
                return (
                  <div key={i} className="ted-warn">
                    ⚠ {seg.text}
                  </div>
                );
              }
              return (
                <div key={i} className="ted-seg">
                  {seg.kind === "block" && (
                    <div className="ted-seg-label">
                      ── block: {seg.id}@{seg.version} ({seg.position}{seg.scope === "all" ? ", global" : ""}) ──
                    </div>
                  )}
                  <div className="ted-content">
                    <Markdown>{seg.text}</Markdown>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {animate && !isNew && (
        <AnimateVariantEditor info={animate} title={t.title} draft={animateDraft} onDraft={setAnimateDraft} change={variantChange} onChange={setVariantChange} />
      )}

      <div className="bl-bw">
        {promptDirty ? (
          <>
            <button className="bl-btn hot" disabled={!idValid || busy || needsVariantJudgement} onClick={() => save("breaking")}>
              &#10003; CREATE {nextVersion} · BREAKING
            </button>
            <button className="bl-btn hot" disabled={!idValid || busy || needsVariantJudgement} onClick={() => save("compatible")}>
              &#10003; CREATE {nextVersion} · COMPATIBLE
            </button>
            <span className="hint">
              Judge this change: BREAKING = runs before and after must not be compared or paired; COMPATIBLE = they still
              can be. Harness, system and block-wording changes are not breaking.
            </span>
          </>
        ) : (
          <button className="bl-btn hot" disabled={!idValid || busy || needsVariantJudgement} onClick={() => save()}>
            &#10003; {isNew ? "SAVE v1" : `SAVE (stays ${latestVersion})`}
          </button>
        )}
        {!idValid && <span className="hint">id must be a lowercase slug (2–41 chars)</span>}
        {needsVariantJudgement && <span className="hint" data-testid="animate-save-blocked">Judge the animated version's change (BREAKING or COMPATIBLE) above to save.</span>}
        {msg && <span className="hint">{msg}</span>}
      </div>
    </div>
  );
}
