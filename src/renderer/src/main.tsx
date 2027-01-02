import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

// 全局拦截外部文件拖放默认导航行为（不影响应用内组件自身的拖拽冒泡）
window.addEventListener('dragover', (event) => {
  event.preventDefault();
});
window.addEventListener('drop', (event) => {
  event.preventDefault();
});

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root container #root not found.');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>
);
