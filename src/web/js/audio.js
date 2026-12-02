import {app, button, clock, element, field, post} from "./util.js";
import {audioEdit, change, removeRange, restoreSnapshot, snapshot, state, total} from "./model.js";
import {watchJob} from "./jobs.js";
import {addTab} from "./panels.js";

let recording = null, microphonePending = false;
let checking = false, report = null;
let listening = false, sample = null;
let threshold = -35, minimum = 0.5;

async function recordNarration() {
  if (recording) {
    if (recording.state === "recording") recording.stop();
    return;
  }
  if (microphonePending || !state.clips.length) return;
  const first = state.clips[0].id, at = state.playhead;
  let stream;
  microphonePending = true;
  app.refresh();
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio: true});
    if (state.clips[0]?.id !== first) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    recorder.ondataavailable = ({data}) => { if (data.size) chunks.push(data); };
    let failed = false;
    recorder.onerror = () => {
      failed = true;
      app.setStatus("마이크 녹음을 마칠 수 없습니다.");
    };
    recorder.onstop = async () => {
      stream.getTracks().forEach(track => track.stop());
      recording = null;
      app.refresh();
      if (failed || !chunks.length) return;
      const type = recorder.mimeType;
      const suffix = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      try {
        await app.saveNarration(new File(chunks, `내레이션-${stamp}.${suffix}`, {type}), at, first);
      } catch (error) {
        app.setStatus("녹음 파일 저장 실패 · " + error.message);
      }
    };
    recorder.start(1000);
    recording = recorder;
    app.setStatus(`내레이션 녹음 중 · 시작 위치 ${clock(at)}`);
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop());
    app.setStatus("마이크를 열 수 없습니다 · " + error.message);
  } finally {
    microphonePending = false;
    app.refresh();
  }
}

const stillCurrent = entry => entry && entry.first === state.clips[0]?.id
  && entry.key === JSON.stringify(audioEdit());

async function previewAudio() {
  if (listening || !state.clips.length || state.playhead >= total()) return;
  const project = audioEdit();
  const entry = {first: state.clips[0].id, key: JSON.stringify(project)};
  listening = true;
  sample = null;
  app.pause();
  app.refresh();
  const finish = message => {
    listening = false;
    app.refresh();
    app.setStatus(message);
  };
  try {
    const job = await post("/api/audio-preview", {project, start: state.playhead});
    watchJob(job, {
      onDone: done => {
        if (!stillCurrent(entry)) {
          finish("편집이 바뀌었습니다. 현재 편집에서 다시 미리 듣기를 누르세요.");
          return;
        }
        const {media, start, end} = done.result;
        sample = {...entry, player: element("audio", {controls: true, src: "/api/media/" + media,
                                                       ariaLabel: "처리된 소리"}),
                  label: `${clock(start)} – ${clock(end)}`};
        finish("처리된 소리를 재생할 수 있습니다.");
      },
      onFail: failed => finish(failed.error),
      onCancel: () => finish("미리 듣기를 취소했습니다."),
    });
  } catch (error) {
    finish(error.message);
  }
}

async function findSilence() {
  if (checking || !state.clips.length) return;
  const project = audioEdit();
  const entry = {first: state.clips[0].id, key: JSON.stringify(project), ranges: []};
  checking = true;
  report = null;
  app.refresh();
  const finish = message => {
    checking = false;
    app.refresh();
    app.setStatus(message);
  };
  try {
    const job = await post("/api/silence", {project, threshold, minimum});
    watchJob(job, {
      onDone: done => {
        if (!stillCurrent(entry)) {
          finish("편집이 바뀌었습니다. 무음 구간을 다시 찾으세요.");
          return;
        }
        entry.ranges = done.result.ranges.map(range => ({...range, selected: true}));
        report = entry;
        finish(entry.ranges.length ? `무음 구간 ${entry.ranges.length}개를 찾았습니다.` : "무음 구간이 없습니다.");
      },
      onFail: failed => finish(failed.error),
      onCancel: () => finish("무음 구간 찾기를 취소했습니다."),
    });
  } catch (error) {
    finish(error.message);
  }
}

function removeSilence() {
  if (!stillCurrent(report)) return;
  const ranges = report.ranges.filter(range => range.selected);
  if (!ranges.length) return;
  const before = snapshot(), duration = total();
  app.pause();
  change(() => {
    for (const {start, end} of [...ranges].reverse()) removeRange(start, end);
    if (!state.clips.length || total() === duration) {
      restoreSnapshot(before);
      return;
    }
    state.selection = null;
    state.picked = [];
    state.marks = {in: null, out: null};
    report = null;
  });
  if (report) {
    app.setStatus("적용 후 남는 영상이 없거나 제거할 프레임이 없습니다. 구간 선택을 확인하세요.");
  } else {
    app.seek(Math.min(ranges[0].start, total()));
    app.setStatus(`무음 구간을 적용했습니다 · ${clock(duration - total())} 줄었습니다.`);
  }
}

addTab("audio", "오디오", body => {
  const canEdit = state.clips.length > 0 && app.engineReady?.();
  const record = button(recording ? "녹음 중지" : "내레이션 녹음", recordNarration, recording ? "danger" : "");
  record.disabled = microphonePending || (!recording && (!canEdit || !navigator.mediaDevices?.getUserMedia));
  const find = button("무음 구간 찾기", findSilence, "primary");
  find.disabled = !canEdit || checking;
  const listen = button("처리된 소리 미리 듣기", previewAudio);
  listen.disabled = !canEdit || listening;
  const db = element("input", {type: "number", min: -80, max: -10, step: 1, value: threshold});
  const duration = element("input", {type: "number", min: 0.1, max: 10, step: 0.1, value: minimum});
  db.onchange = () => { if (db.validity.valid && db.value !== "") threshold = db.valueAsNumber; else db.value = threshold; };
  duration.onchange = () => { if (duration.validity.valid && duration.value !== "") minimum = duration.valueAsNumber; else duration.value = minimum; };
  body.append(element("div", {className: "panel-actions caption-actions"}, record, listen));
  if (stillCurrent(sample)) {
    body.append(field(sample.label, sample.player));
  } else if (sample) {
    sample.player.pause();
    sample = null;
  }
  body.append(
              field("기준 (dB)", db), field("최소 길이 (초)", duration), find);
  if (!stillCurrent(report) || !report.ranges.length) return;
  const apply = button("선택 구간 삭제", removeSilence, "danger");
  apply.disabled = !report.ranges.some(range => range.selected);
  const list = element("div", {className: "silence-list"});
  for (const range of report.ranges) {
    const time = `${clock(range.start)} – ${clock(range.end)}`;
    const checked = element("input", {type: "checkbox", checked: range.selected, ariaLabel: `${time} 삭제 범위 선택`});
    checked.onchange = () => {
      range.selected = checked.checked;
      apply.disabled = !report?.ranges.some(item => item.selected);
    };
    list.append(element("div", {}, checked, button(time, () => app.seek(range.start))));
  }
  body.append(list, apply);
});
