import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { applyInitialTheme } from "./ConsoleShell.js";
import "./style.css";
applyInitialTheme();
createRoot(document.getElementById("root")!).render(<App />);
