// This guard is separate from the app so a missing or broken app bundle also
// produces a retry button rather than leaving an endless loading screen.
(() => {
  const fail = text => {
    if (document.documentElement.dataset.state === "ready") return;
    document.documentElement.dataset.state = "error";
    document.getElementById("current-mode").textContent = "状态读取失败";
    document.getElementById("current-detail").textContent = "点击重试，重新读取浏览器代理设置。";
    document.getElementById("ownership").textContent = "读取失败";
    const feedback = document.getElementById("feedback");
    feedback.textContent = text;
    feedback.dataset.tone = "error";
    feedback.hidden = false;
    document.getElementById("retry-state").hidden = false;
  };
  document.getElementById("retry-state").addEventListener("click", () => location.reload());
  setTimeout(() => {
    if (!["ready", "error"].includes(document.documentElement.dataset.state)) {
      fail("初始化超时，请点击重试；如果刚更新插件，请在扩展管理页重新加载 Myproxy。");
    }
  }, 6000);
  window.addEventListener("error", event => {
    if (event.target instanceof HTMLScriptElement || event.error) {
      fail("插件脚本启动失败，请在扩展管理页重新加载 Myproxy 后重试。");
    }
  }, true);
})();
