import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { SceneBoundary } from "./SceneBoundary";

const Boom = () => { throw new Error("glb 404"); };

describe("SceneBoundary", () => {
  it("contains a failing child so siblings and the page survive", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<div><SceneBoundary name="villa"><Boom /></SceneBoundary><p>still here</p></div>);
    expect(screen.getByText("still here")).toBeTruthy();
  });
  it("renders children when nothing fails", () => {
    render(<SceneBoundary name="ok"><p>fine</p></SceneBoundary>);
    expect(screen.getByText("fine")).toBeTruthy();
  });
});
