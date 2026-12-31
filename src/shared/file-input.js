// 拖入文件与系统选择框走同一套校验。只响应文件，不跟随拖入页面的地址。
let pendingPicker = null;

export function cancelFilePicker() {
  pendingPicker?.remove();
  pendingPicker = null;
}

document.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer) {
    const area = event.target.closest('.drop-area');
    const accepts = area?.querySelector('input[type=file]:enabled') && hasFiles(event);
    event.dataTransfer.dropEffect = accepts ? 'copy' : 'none';
  }
});
document.addEventListener('drop', (event) => event.preventDefault());

function hasFiles(event) {
  return event.dataTransfer?.types.includes('Files');
}

export function bindFilePicker(input, button, onFiles) {
  function selected({ target }) {
    try {
      if (input.disabled || !target.isConnected || !target.files.length) return;
      cancelFilePicker();
      onFiles(target.files);
    } finally {
      target.value = '';
    }
  }
  input.addEventListener('change', selected);
  button.addEventListener('click', () => {
    if (input.disabled) return;
    cancelFilePicker();
    // 单次文件框与当前视图绑定。离页或清空时移除，迟到的 change 无法写入已复用的页面。
    const picker = input.cloneNode();
    picker.removeAttribute('id');
    picker.addEventListener('change', selected, { once: true });
    // 部分浏览器会先派发 cancel 再返回选择结果，保留至下次选择或清空，最多一个。
    pendingPicker = picker;
    input.after(picker);
    picker.click();
  });
}

export function bindFileInput(input, button, onFiles) {
  bindFilePicker(input, button, onFiles);
  const area = input.closest('.drop-area');
  area.addEventListener('dragenter', (event) => {
    if (!input.disabled && hasFiles(event)) area.classList.add('dragging');
  });
  area.addEventListener('dragleave', (event) => {
    if (!area.contains(event.relatedTarget)) area.classList.remove('dragging');
  });
  area.addEventListener('drop', (event) => {
    event.preventDefault();
    area.classList.remove('dragging');
    const files = event.dataTransfer?.files;
    if (input.disabled || !files?.length || document.querySelector('dialog[open]')) return;
    cancelFilePicker();
    onFiles(files);
  });
  window.addEventListener('pagehide', () => area.classList.remove('dragging'));
}
