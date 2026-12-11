// repository: agent-desk
// path: frontend/src/components/Button.tsx
// commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
// lines: 1-8 (trimmed)
export function Button({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return <button onClick={onClick}>{children}</button>;
}
