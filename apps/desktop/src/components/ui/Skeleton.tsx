import type { FC } from "react";
import "./Skeleton.css";

export interface SkeletonProps {
  width?: string;
  height?: number;
  borderRadius?: number;
}

interface SkeletonComponent extends FC<SkeletonProps> {
  Text: FC<{ lines?: number }>;
  Card: FC;
}

const SkeletonBase: FC<SkeletonProps> = ({
  width = "100%",
  height = 16,
  borderRadius = 4,
}) => (
  <div
    className="skeleton"
    style={{
      width,
      height: `${height}px`,
      borderRadius: `${borderRadius}px`,
    }}
    aria-hidden="true"
  />
);

const Skeleton = SkeletonBase as SkeletonComponent;

Skeleton.Text = ({ lines = 1 }) => (
  <div className="skeleton-text">
    {Array.from({ length: lines }, (_, i) => (
      <SkeletonBase
        key={i}
        height={12}
        // Last line narrower for natural-paragraph feel.
        width={i === lines - 1 && lines > 1 ? "60%" : "100%"}
      />
    ))}
  </div>
);

Skeleton.Card = () => (
  <div className="skeleton-card">
    <SkeletonBase height={14} width="70%" />
    <SkeletonBase height={12} width="40%" />
  </div>
);

export { Skeleton };
