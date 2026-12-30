import { report, run } from './run.ts';
import { names, type Key } from './checks.ts';
import { newHash, saveReport } from './save.ts';

function el<T extends HTMLElement = HTMLElement>(selector: string) {
  return document.querySelector<T>(selector)!;
}
const start = el<HTMLButtonElement>('#start'),
  copy = el<HTMLButtonElement>('#copy'),
  download = el<HTMLButtonElement>('#download'),
  extended = el<HTMLInputElement>('#extended'),
  output = el<HTMLTextAreaElement>('textarea'),
  preview = el<HTMLDetailsElement>('#preview'),
  notice = el('#notice');
const keys = Object.keys(names) as Key[];
el<HTMLProgressElement>('progress').max = keys.length;
const entries = keys.map((key, i) => {
  const box = document.createElement('details');
  const header = document.createElement('summary'),
    number = document.createElement('span'),
    content = document.createElement('div'),
    label = document.createElement('strong'),
    detail = document.createElement('div'),
    status = document.createElement('span'),
    pre = document.createElement('pre');
  number.textContent = String(i + 1).padStart(2, '0');
  label.textContent = names[key];
  content.append(label, detail);
  header.append(number, content, status);
  box.append(header, pre);
  el('#checks').append(box);
  return { box, detail, status, pre, key };
});
let controller: AbortController | undefined;
let data = report(false);
const receipt = el('#receipt'),
  code = el('#hash'),
  saveState = el('#save-state'),
  save = el<HTMLButtonElement>('#save-report'),
  copyHash = el<HTMLButtonElement>('#copy-hash');
const receiptKey = 'starvalley.diagnostics.last';
function remember(hash: string) {
  try {
    sessionStorage.setItem(receiptKey, JSON.stringify({ hash, saved: true, time: Date.now() }));
  } catch {
    /* Private browsing may disable storage. */
  }
}
function showCode(hash: string, message: string) {
  receipt.hidden = false;
  code.textContent = hash;
  copyHash.textContent = '复制诊断码';
  saveState.textContent = message;
  saveState.dataset.failed = 'false';
  save.hidden = true;
}
save.onclick = async () => {
  if (controller || start.disabled || save.disabled || save.hidden || !data.completed) return;
  const hash = data.hash;
  save.disabled = true;
  start.disabled = true;
  saveState.dataset.failed = 'false';
  saveState.textContent = '正在保存报告…';
  const problem = await saveReport(hash, JSON.stringify(data));
  if (problem) {
    saveState.dataset.failed = 'true';
    saveState.textContent = problem + '，尚未确认保存。请保留此页，点击按钮重试。';
    save.disabled = false;
  } else {
    save.hidden = true;
    remember(hash);
    saveState.textContent = '已保存到服务器，提供上方诊断码即可排查。';
  }
  start.disabled = false;
};
copyHash.onclick = async () => {
  try {
    await navigator.clipboard.writeText(code.textContent || '');
    copyHash.textContent = '已复制';
  } catch {
    window.getSelection()?.selectAllChildren(code);
    copyHash.textContent = '请手动复制';
  }
};
function render() {
  let count = 0;
  for (const { box, detail, status, pre, key } of entries) {
    const row = data.checks[key];
    if (!['等待', '检测中'].includes(row.state)) count++;
    status.textContent = row.state;
    box.dataset.state = row.state;
    detail.textContent =
      (row.detail || '') + (row.duration != null ? ' · ' + row.duration + ' ms' : '');
    pre.textContent =
      row.state === '等待'
        ? '检测后可查看详细数据'
        : JSON.stringify(
            {
              ...row.evidence,
              ...(key === 'result' ? { events: data.serverEvents } : {}),
              ...(key === 'browser'
                ? { navigation: data.navigation, observations: data.observations }
                : {}),
            },
            null,
            2,
          );
  }
  el('#count').textContent = count + ' / ' + keys.length;
  el<HTMLProgressElement>('progress').value = count;
  const done = !!data.completed;
  const issues = entries.filter(({ key }) =>
    ['失败', '注意'].includes(data.checks[key].state),
  ).length;
  el('#title').textContent = done
    ? data.stopped
      ? '检测已停止'
      : issues
        ? issues + ' 项需要关注'
        : data.recentSendDenial
          ? '近期有请求被拒绝'
          : '全部检测通过'
    : controller
      ? '正在检测'
      : '等待检测';
  const summary = el('#summary');
  summary.replaceChildren();
  const lines = done
    ? data.findings
    : controller
      ? ['检测结束后可先查看报告，再决定是否保存到服务器。']
      : [
          '请先在此浏览器登录工作区。未登录时仅能检测基础网络和会话状态。',
          '点击各项可展开技术细节。',
        ];
  for (const message of lines) {
    const p = document.createElement('p');
    p.textContent = message;
    summary.append(p);
  }
  if (done) output.value = JSON.stringify(data, null, 2);
  preview.hidden = copy.disabled = download.disabled = !done;
}
start.onclick = async () => {
  if (controller) {
    controller.abort();
    return;
  }
  start.disabled = true;
  const hash = await newHash();
  showCode(hash, '检测进行中，报告尚未保存。');
  data = report(extended.checked, hash);
  controller = new AbortController();
  start.disabled = false;
  start.textContent = '停止检测';
  extended.disabled = true;
  output.value = '';
  notice.textContent = '';
  preview.open = false;
  try {
    await run(data, controller.signal, render);
  } finally {
    controller = undefined;
    start.textContent = '重新检测';
    extended.disabled = false;
    render();
    if (data.completed) {
      saveState.textContent =
        (data.stopped ? '部分报告' : '报告') + '仅在本页，尚未保存。刷新或重新检测会清除本次结果。';
      save.disabled = false;
      save.hidden = false;
    }
  }
};
window.addEventListener('pagehide', () => controller?.abort());
extended.onchange = () => {
  el('#estimate').textContent = extended.checked
    ? '约 3 分 20 秒 · 每条通道空闲 65 秒后复测'
    : '约 40 秒 · 保持页面在前台';
};
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(output.value);
    notice.textContent = '已复制，可粘贴到对话中。';
  } catch {
    preview.open = true;
    output.select();
    notice.textContent = '已选中报告，请手动复制。';
  }
};
download.onclick = () => {
  const url = URL.createObjectURL(new Blob([output.value], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'starvalley-' + data.hash + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
};
render();
start.disabled = false;
el('#boot').hidden = true;
el('#tool').hidden = false;
try {
  const last = JSON.parse(sessionStorage.getItem(receiptKey) || 'null');
  if (
    last?.saved === true &&
    /^[a-f0-9]{32}$/.test(last.hash) &&
    Date.now() - last.time < 7 * 86400000
  ) {
    showCode(last.hash, '最近一次保存成功的诊断码。');
  }
} catch {
  /* No usable receipt in this tab. */
}
