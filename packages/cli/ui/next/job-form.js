// Stub: drawn by its screen once that screen is built.

export function render(root, words) {
  const p = document.createElement("p");
  p.className = "not-built";
  p.textContent = words.not_built;
  root.replaceChildren(p);
}
