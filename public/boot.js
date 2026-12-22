/* 首帧防闪：在样式与主脚本生效前，按上次启动缓存先隐藏侧边栏或进入沉浸布局。
   同步加载、零依赖；任何异常都直接忽略，不能影响后续启动。 */
(function () {
  try {
    var storage = window.localStorage;
    if (!storage) return;
    var root = document.documentElement;
    if (storage.getItem('blue-editor:boot-sidebar') === '0') root.classList.add('boot-sidebar-hidden');
    if (storage.getItem('blue-editor:boot-immersive') === '1') root.classList.add('boot-immersive');
  } catch (e) {
    // 无痕模式或本地存储被禁用时跳过首帧防闪
  }
})();
