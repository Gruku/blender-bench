// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import AnimatedTaskIcon, { ANIMATED_TASK_LABEL } from "./AnimatedTaskIcon";
import { AnimatedTasksContext, TaskAnimIcon } from "./animatedTasksContext";

afterEach(cleanup);

it("renders a labelled icon only for animated tasks", () => {
  const { container, rerender } = render(<AnimatedTaskIcon animated />);
  expect(screen.getByRole("img", { name: ANIMATED_TASK_LABEL })).toBeTruthy();
  expect(container.querySelector("title")?.textContent).toBe(ANIMATED_TASK_LABEL);
  rerender(<AnimatedTaskIcon animated={false} />);
  expect(container.querySelector("svg")).toBeNull();
  rerender(<AnimatedTaskIcon />);
  expect(container.querySelector("svg")).toBeNull();
});

it("looks a task id up in the surrounding animated set", () => {
  render(
    <AnimatedTasksContext.Provider value={new Set(["otter-shake"])}>
      <p data-testid="yes"><TaskAnimIcon task="otter-shake" /></p>
      <p data-testid="no"><TaskAnimIcon task="smoke-cube" /></p>
      <p data-testid="none"><TaskAnimIcon task={null} /></p>
    </AnimatedTasksContext.Provider>,
  );
  expect(screen.getByTestId("yes").querySelector("svg")).not.toBeNull();
  expect(screen.getByTestId("no").querySelector("svg")).toBeNull();
  expect(screen.getByTestId("none").querySelector("svg")).toBeNull();
});

it("shows nothing without a provider", () => {
  const { container } = render(<TaskAnimIcon task="otter-shake" />);
  expect(container.querySelector("svg")).toBeNull();
});
