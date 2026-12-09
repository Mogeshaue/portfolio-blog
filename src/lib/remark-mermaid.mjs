// Turns ```mermaid code fences into <pre class="mermaid"> so they skip syntax
// highlighting and can be drawn as diagrams in the browser
// (see the script in src/layouts/ArticleBottomLayout.astro).
const escapeHtml = (text) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export default function remarkMermaid() {
  const walk = (node) => {
    if (!node.children) return
    node.children = node.children.map((child) => {
      if (child.type === "code" && child.lang === "mermaid") {
        return { type: "html", value: `<pre class="mermaid">${escapeHtml(child.value)}</pre>` }
      }
      walk(child)
      return child
    })
  }
  return (tree) => walk(tree)
}
