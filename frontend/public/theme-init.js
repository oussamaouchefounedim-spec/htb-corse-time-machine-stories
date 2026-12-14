// Apply the saved theme before the page paints (no flash). ?theme=light|dark overrides it.
// Kept as a separate file (not inline) so the Content-Security-Policy can forbid inline scripts.
(function () {
  var q = new URLSearchParams(location.search).get("theme");
  var t = q === "light" || q === "dark" ? q : localStorage.getItem("theme");
  if (t === "light") document.documentElement.dataset.theme = "light";
})();
