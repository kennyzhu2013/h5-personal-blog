const FEED_OPTIONS = [
  { value: "published", label: "发布时间" },
  { value: "updated", label: "最近更新" },
];

export default function FeedSort({ value = "published", onChange, options = FEED_OPTIONS, label = "排序" }) {
  return (
    <div className="feed-sort" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={value === option.value ? "active" : undefined}
          aria-pressed={value === option.value}
          onClick={() => onChange?.(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
