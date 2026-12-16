// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import RouteBadge from "./RouteBadge";

afterEach(cleanup);

it("labels the anthropic, openai and openrouter routes", () => {
  render(<><RouteBadge route="anthropic" /><RouteBadge route="openai" /><RouteBadge route="openrouter" /></>);
  expect(screen.getByText("Anthropic API")).toBeTruthy();
  expect(screen.getByText("OpenAI API")).toBeTruthy();
  expect(screen.getByText("OpenRouter")).toBeTruthy();
});

it("renders nothing when the route is absent or unknown", () => {
  const { container } = render(<><RouteBadge route={undefined} /><RouteBadge route={null} /><RouteBadge route="other" /></>);
  expect(container.textContent).toBe("");
});


it("labels the google route by backend: Gemini API by default, Vertex AI when recorded", () => {
  render(<><RouteBadge route="google" /><RouteBadge route="google" backend="gemini-api" /><RouteBadge route="google" backend="vertex" /></>);
  expect(screen.getAllByText("Gemini API")).toHaveLength(2);
  expect(screen.getByText("Vertex AI")).toBeTruthy();
});

it("ignores a backend on routes that have only one", () => {
  render(<RouteBadge route="openai" backend="vertex" />);
  expect(screen.getByText("OpenAI API")).toBeTruthy();
});
