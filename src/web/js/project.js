// Project files (.vedit): save, open, relink moved files, and autosave.

import {$, app, clock, getJson, post} from "./util.js";
import {watchJob} from "./jobs.js";
import {EMPTY_SNAPSHOT, loadEdit, resetHistory, selected, snapshot, state, toEdit} from "./model.js";

// Snapshots of the edit when last saved and last autosaved; both start as the
// empty edit, so opening the page never overwrites the previous session's autosave.
let savedSnapshot = EMPTY_SNAPSHOT, autosaved = EMPTY_SNAPSHOT, autosaveTimer = 0;

export const dirty = () => snapshot() !== savedSnapshot;

export function renderTitle() {
  const name = state.projectPath ? state.projectPath.split(/[\\/]/).pop()
    : state.clips.length && state.clips[0].source ? state.sources[state.clips[0].source].name : "";
  const changed = state.clips.length > 0 && dirty();
  $("filename").textContent = name + (changed ? " • 저장 안 됨" : "");
  document.title = (changed ? "• " : "") + (name ? name + " — " : "") + "영상 편집기";
}

function firstSourcePath() {
  const clip = state.clips.find(each => each.source);
  return clip ? state.sources[clip.source].path : null;
}

export function saveProject(saveAs = false) {
  if (!state.clips.length) return;
  return app.withBusy(async () => {
    const result = await post("/api/project/save", {edit: toEdit(), path: saveAs ? null : state.projectPath});
    if (!result.path) return;  // The save dialog was cancelled.
    state.projectPath = result.path;
    savedSnapshot = snapshot();
    app.setStatus("프로젝트를 저장했습니다 · " + result.path);
    renderTitle();
  });
}

export async function pickFile(kind) { return (await post("/api/browse", {kind})).path; }

export async function openFile(kind, path) {
  const info = await post("/api/open", {path, kind});
  state.sources[info.id] = info;
  return info;
}

// Load a project the server opened. Files that moved are asked for again; a
// replacement of another length still opens, with a warning.
async function applyProject(result, clean) {
  const ids = {}, notes = [];
  for (const [key, info] of Object.entries(result.files)) {
    state.sources[info.id] = info;
    ids[key] = info.id;
  }
  for (const missing of result.missing) {
    app.setStatus(`파일을 찾을 수 없습니다: ${missing.path} — 옮긴 위치에서 다시 고르세요.`);
    const path = await pickFile(missing.kind);
    if (!path) throw new Error(`${missing.name}의 새 위치를 고르지 않아 프로젝트를 열지 못했습니다.`);
    const info = await openFile(missing.kind, path);
    if (missing.duration && Math.abs(info.duration - missing.duration) > 100_000) {
      notes.push(`${info.name}의 길이(${clock(info.duration)})가 원래 파일(${clock(missing.duration)})과 다릅니다.`);
    }
    ids[missing.key] = info.id;
  }
  app.pause();
  loadEdit(result.edit, ids);
  resetHistory();
  state.selection = null;
  state.playhead = 0;
  state.marks = {in: null, out: null};
  state.projectPath = result.path;
  savedSnapshot = clean ? snapshot() : "";
  app.refresh(true);
  for (const entry of result.rederive ?? []) remake(entry, clean);
  return notes;
}

// A reversed or stabilised copy this PC does not have yet: make it, then use it.
async function remake(entry, clean) {
  try {
    const job = await post("/api/derive", {source: entry.id, op: entry.op});
    app.setStatus("프로젝트의 역재생·흔들림 보정 사본을 다시 만드는 중입니다… (오른쪽 아래 진행 상황)");
    watchJob(job, {onDone: done => {
      const info = done.result;
      state.sources[info.id] = info;
      const wasClean = clean && !dirty();
      for (const item of [...state.clips, ...state.overlays, ...state.sounds]) {
        if (item.source === entry.id) item.source = info.id;
      }
      state.bin = state.bin.map(id => (id === entry.id ? info.id : id));
      if (wasClean) savedSnapshot = snapshot();
      app.refresh(true);
    }});
  } catch (error) {
    app.setStatus(error.message);
  }
}

export function openProject() {
  if (app.isBusy()) return;
  if (state.clips.length && dirty() && !confirm("저장하지 않은 편집이 있습니다. 닫고 프로젝트를 열까요?")) return;
  return app.withBusy(async () => {
    const result = await post("/api/project/open", {path: null});
    if (!result.path) return;  // The open dialog was cancelled.
    const notes = await applyProject(result, true);
    app.setStatus([`${result.name}을(를) 열었습니다.`, ...notes].join(" "));
  });
}

export const restoreAutosave = () => app.withBusy(async () => {
  const result = await post("/api/autosave/restore", {});
  const notes = await applyProject(result, false);
  app.setStatus(["마지막 편집을 복구했습니다. 저장(Ctrl+S)해야 프로젝트 파일에 남습니다.", ...notes].join(" "));
});

// Write the edit to the per-user autosave shortly after it changes.
export function scheduleAutosave() {
  if (snapshot() === autosaved) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(async () => {
    const current = snapshot();
    if (current === autosaved) return;
    $("restore").hidden = true;  // This session's work now replaces the older autosave.
    try {
      await post("/api/autosave", {edit: toEdit(), project: state.projectPath});
      autosaved = current;
    } catch {
      // Keep editing; the next change tries again.
    }
  }, 1500);
}

function savedAtLabel(text) {
  const match = /^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(text);
  return match ? ` (${Number(match[1])}월 ${Number(match[2])}일 ${match[3]}:${match[4]})` : "";
}

export async function offerRestore() {
  try {
    const summary = await getJson("/api/autosave");
    if (summary.available && !state.clips.length) {
      $("restore").textContent = "마지막 편집 복구" + savedAtLabel(summary.saved_at);
      $("restore").hidden = false;
    }
  } catch {
    // Without an autosave there is nothing to offer.
  }
}

export {firstSourcePath, selected};
