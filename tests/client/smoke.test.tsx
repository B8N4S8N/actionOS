// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import PageHeader from "../../src/components/PageHeader";

describe("PageHeader", () => {
  it("renders title, subtitle, icon, and actions cleanly", () => {
    render(
      <PageHeader
        title="Operations Dashboard"
        subtitle="Main Shelter Site"
        icon={<span data-testid="header-icon">*</span>}
        actions={<button type="button">New Entry</button>}
      />
    );

    expect(screen.getByRole("heading", { level: 1, name: "Operations Dashboard" })).toBeInTheDocument();
    expect(screen.getByText("Main Shelter Site")).toBeInTheDocument();
    expect(screen.getByTestId("header-icon")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New Entry" })).toBeInTheDocument();
  });

  it("renders with only the required title prop", () => {
    render(<PageHeader title="Inventory" />);

    expect(screen.getByRole("heading", { level: 1, name: "Inventory" })).toBeInTheDocument();
  });
});
