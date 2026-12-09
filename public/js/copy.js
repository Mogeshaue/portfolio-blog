// Code blocks get a header bar with their language and a Copy button.
// Commands written as inline code inside tables (cheat sheets) copy on click.
(() => {
  const ICON_COPY = '<svg class="icon-copy" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
  const ICON_DONE = '<svg class="icon-done" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
  const HIDDEN_LANGS = ["plaintext", "text", "txt"]

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // older browsers, or pages not served over https
      const area = document.createElement("textarea")
      area.value = text
      area.style.cssText = "position:fixed;opacity:0"
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand("copy")
      area.remove()
      return ok
    }
  }

  function flash(el) {
    el.classList.add("copied")
    clearTimeout(el.copiedTimer)
    el.copiedTimer = setTimeout(() => el.classList.remove("copied"), 1600)
  }

  // Code blocks
  document.querySelectorAll("pre > code").forEach((code) => {
    const pre = code.parentElement
    if (pre.classList.contains("mermaid") || pre.parentElement.classList.contains("code-block")) return

    const lang = (pre.dataset.language || "").toLowerCase()
    const bar = document.createElement("div")
    bar.className = "code-bar"
    const label = document.createElement("span")
    label.className = "code-lang"
    label.textContent = HIDDEN_LANGS.includes(lang) ? "" : lang
    bar.appendChild(label)

    const button = document.createElement("button")
    button.type = "button"
    button.className = "code-copy"
    button.setAttribute("aria-label", "Copy code")
    button.innerHTML = `${ICON_COPY}${ICON_DONE}<span class="label-copy">Copy</span><span class="label-done">Copied</span>`
    button.addEventListener("click", async () => {
      if (await copyText(code.innerText.replace(/\n+$/, ""))) flash(button)
    })
    bar.appendChild(button)

    const block = document.createElement("div")
    block.className = "code-block"
    pre.parentNode.insertBefore(block, pre)
    block.append(bar, pre)
  })

  // Inline commands in tables
  document.querySelectorAll("article td > code").forEach((code) => {
    code.classList.add("copyable")
    code.title = "Click to copy"
    code.addEventListener("click", async () => {
      if (await copyText(code.innerText)) flash(code)
    })
  })
})()
