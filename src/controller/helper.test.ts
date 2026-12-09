import { Request } from "express";

import { getPagination } from "./helper";

const requestWithQuery = (query: Record<string, unknown>): Request =>
  ({ query }) as unknown as Request;

describe("getPagination", () => {
  it("defaults to 100 per page at page 0", () => {
    expect(getPagination(requestWithQuery({}))).toEqual({ take: 100, skip: 0 });
  });

  it("honors a limit below the cap", () => {
    expect(getPagination(requestWithQuery({ limit: "10", page: "2" }))).toEqual(
      { take: 10, skip: 20 },
    );
  });

  it("caps limit at 100 and pages by the capped size", () => {
    expect(
      getPagination(requestWithQuery({ limit: "500", page: "1" })),
    ).toEqual({ take: 100, skip: 100 });
  });

  it("treats non-numeric limit and page as defaults", () => {
    expect(
      getPagination(requestWithQuery({ limit: "abc", page: "xyz" })),
    ).toEqual({ take: 100, skip: 0 });
  });

  it("ignores negative page numbers", () => {
    expect(getPagination(requestWithQuery({ page: "-3" }))).toEqual({
      take: 100,
      skip: 0,
    });
  });
});
