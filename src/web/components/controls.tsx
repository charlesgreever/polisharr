import type { ComponentProps } from "react";

type ButtonProps = ComponentProps<"button"> & { variant?: "default" | "outline" | "destructive" };

export function Button({ variant = "default", type = "button", className = "", ...props }: ButtonProps) {
  const style = variant === "default" ? "btn" : variant === "outline" ? "btn-secondary" : "btn-secondary danger";
  return <button data-slot="button" type={type} className={`${style} ${className}`} {...props} />;
}

export function Input(props: ComponentProps<"input">) {
  return <input data-slot="input" {...props} />;
}

export function NativeSelect(props: ComponentProps<"select">) {
  return <select data-slot="native-select" {...props} />;
}
