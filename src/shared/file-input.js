// 拖入文件与系统选择框走同一套校验。只响应文件，不跟随拖入页面的地址。
let pendingPicker = null;

// 按住回车时，清空、交换或下载后的新焦点可能落到另一个按钮上。
document.addEventListener('keydown', (event) => {
  if (event.repeat && event.key === 'Enter' && event.target.closest('button, a')) event.preventDefault();
});

export function cancelFilePicker() {
  pendingPicker?.remove();
  pendingPicker = null;
}

document.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer) {
    const area = event.target.closest('.drop-area');
    event.dataTransfer.dropEffect = area?.classList.contains('dragging') ? 'copy' : 'none';
  }
});
document.addEventListener('drop', (event) => event.preventDefault());

function hasFiles(event) {
  return event.dataTransfer?.types.includes('Files');
}

export function bindFilePicker(input, button, onFiles) {
  function selected({ target }, keyboard = false) {
    try {
      if (input.disabled || button.hidden || !target.isConnected || !target.files.length) return;
      cancelFilePicker();
      onFiles(target.files, keyboard);
    } finally {
      target.value = '';
    }
  }
  input.addEventListener('change', selected);
  button.addEventListener('click', ({ detail }) => {
    if (input.disabled || button.hidden) return;
    cancelFilePicker();
    // 单次文件框与当前视图绑定。离页或清空时移除，迟到的 change 无法写入已复用的页面。
    const picker = input.cloneNode();
    picker.removeAttribute('id');
    // 用触发选择框的点击类型区分键盘与指针，拖放时按钮也可能仍有键盘焦点。
    picker.addEventListener('change', (event) => selected(event, detail === 0), { once: true });
    // 部分浏览器会先派发 cancel 再返回选择结果，保留至下次选择或清空，最多一个。
    pendingPicker = picker;
    input.after(picker);
    picker.click();
  });
}

export function bindFileInput(input, button, onFiles) {
  bindFilePicker(input, button, onFiles);
  // 追加按钮位于整批替换区域内。只高亮并处理离落点最近的投放区。
  const area = button.closest('.drop-area');
  const available = () => !input.disabled && !button.hidden && !button.disabled && !document.querySelector('dialog[open]');
  function highlight(event) {
    const active = event.target.closest('.drop-area') === area && hasFiles(event) && available();
    area.classList.toggle('dragging', active);
  }
  area.addEventListener('dragenter', highlight);
  area.addEventListener('dragover', highlight);
  area.addEventListener('dragleave', (event) => {
    if (!area.contains(event.relatedTarget)) area.classList.remove('dragging');
  });
  area.addEventListener('drop', (event) => {
    event.preventDefault();
    event.stopPropagation();
    area.classList.remove('dragging');
    const files = event.dataTransfer?.files;
    if (!files?.length || !available()) return;
    cancelFilePicker();
    onFiles(files);
  });
  window.addEventListener('pagehide', () => area.classList.remove('dragging'));
}
