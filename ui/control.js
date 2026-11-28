// Legacy entry kept inert for cached manifests; new releases contribute Settings and Archive only.
export function mountControl({ root }) {
  const section = root.ownerDocument.createElement('p');
  section.textContent =
    'Audit projects are in Settings → Auditor. Reports are in Archive → Auditor.';
  root.replaceChildren(section);
  return () => section.remove();
}
