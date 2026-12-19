export default function Loading() {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        minHeight: "50vh",
        display: "grid",
        placeItems: "center",
        color: "var(--ic-ink-muted)",
        fontSize: 14,
      }}
    >
      載入中…
    </div>
  );
}
