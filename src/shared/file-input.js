// 拖入文件与系统选择框走同一套校验。只响应文件，不跟随拖入页面的地址。
document.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = event.target.closest('.drop-area') && hasFiles(event) ? 'copy' : 'none';
  }
});
document.addEventListener('drop', (event) => event.preventDefault());

function hasFiles(event) {
  return event.dataTransfer?.types.includes('Files');
}

export function bindFilePicker(input, button, onFiles) {
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    try {
      if (input.files.length) onFiles(input.files);
    } finally {
      input.value = '';
    }
  });
}

export function bindFileInput(input, button, onFiles) {
  bindFilePicker(input, button, onFiles);
  const area = input.closest('.drop-area');
  area.addEventListener('dragenter', (event) => {
    if (hasFiles(event)) area.classList.add('dragging');
  });
  area.addEventListener('dragleave', (event) => {
    if (!area.contains(event.relatedTarget)) area.classList.remove('dragging');
  });
  area.addEventListener('drop', (event) => {
    event.preventDefault();
    area.classList.remove('dragging');
    const files = event.dataTransfer?.files;
    if (files?.length && !document.querySelector('dialog[open]')) onFiles(files);
  });
  window.addEventListener('pagehide', () => area.classList.remove('dragging'));
}
