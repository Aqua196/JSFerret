!function(){"use strict";
var cfg={base:"/api/v1",mapKey:"__FAKE_GOOGLE_KEY__"};
// 模拟 webpack 按需加载：页面运行时加载 77 号 chunk，加载完删除 script 标签（只能从 Resource Timing 发现）
setTimeout(function(){var s=document.createElement("script");s.src="/static/js/77.bbb222.chunk.js";s.onload=function(){s.remove()};document.head.appendChild(s)},300);
// 下面的函数从不调用：测试页面本身不请求任何接口
function api(http,orderId,id){
  http.get("/api/v1/user/info");
  http.post(`/api/v1/order/${orderId}/cancel`);
  http.request("/api/v1/user/" + id + "/profile");
  return {url:"/api/v1/admin/config/export",method:"POST"};
}
var routes=[{path:"/dashboard"},{path:"/settings/profile"}];
// 与页面不同站点、也不在白名单的 JS 引用：插件应拒绝拉取
var cdnRef="http://127.0.0.1:__FAKE_PORT__/cdn/should-not-fetch.js";
var mime="application/json",fmt="YYYY/MM/DD",logo="/static/img/logo.png";
window.__main={api:api,routes:routes,cdnRef:cdnRef,cfg:cfg};
}();
//# sourceMappingURL=main.js.map
