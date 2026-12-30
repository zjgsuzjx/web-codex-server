import { report, run } from './run.ts';
import { names, type Key } from './checks.ts';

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
      ? ['检测完成后可下载报告。停止检测也能保留已完成的结果。']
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
  data = report(extended.checked);
  controller = new AbortController();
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
  a.download = 'starvalley-' + data.started.replace(/[:.]/g, '-') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
};
render();
start.disabled = false;
el('#boot').hidden = true;
el('#tool').hidden = false;
