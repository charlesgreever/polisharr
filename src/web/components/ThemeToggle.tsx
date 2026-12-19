import { useState } from "react";
import { readDomTheme, toggleTheme, type Theme } from "../theme";
import { Button } from "./controls";
import { Icons } from "./icons";

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readDomTheme);

  return (
    <Button
      variant="outline"
      className="theme-switch"
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
      onClick={() => setTheme(toggleTheme())}
    >
      {theme === "dark" ? Icons.sun() : Icons.moon()}
    </Button>
  );
}
