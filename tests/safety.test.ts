import { describe, expect, test } from "bun:test";
import { CRAWL_EXTRA_BLOCKLIST, destructiveIn, isCrawlerUnsafeLabel } from "../src/safety.ts";

describe("destructiveIn", () => {
  test("detects whole EN and RU words and returns the offending text", () => {
    expect(destructiveIn("Delete account")).toBe("Delete account");
    expect(destructiveIn("Удалить всё")).toBe("Удалить всё");
    expect(destructiveIn(undefined, "Send money")).toBe("Send money");
  });

  test("ignores words inside larger words and safe labels", () => {
    expect(destructiveIn("undelete", "Sign in", "Cancel")).toBeUndefined();
    expect(destructiveIn()).toBeUndefined();
  });
});

describe("isCrawlerUnsafeLabel", () => {
  test("blocks destructive and session-ending labels", () => {
    expect(isCrawlerUnsafeLabel("Delete account")).toBe(true);
    expect(isCrawlerUnsafeLabel("Log out")).toBe(true);
    expect(isCrawlerUnsafeLabel("Sign out")).toBe(true);
    expect(isCrawlerUnsafeLabel("Выйти")).toBe(true);
    expect(isCrawlerUnsafeLabel("SignOut")).toBe(true);
    expect(isCrawlerUnsafeLabel(undefined, "выход")).toBe(true);
    for (const word of CRAWL_EXTRA_BLOCKLIST) expect(isCrawlerUnsafeLabel(word)).toBe(true);
  });

  test("blocks destructive or session-ending resource ids", () => {
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/logout_button")).toBe(true);
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/log_out")).toBe(true);
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/delete_account")).toBe(true);
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/login_button")).toBe(false);
  });

  test("splits camelCase resource ids before matching", () => {
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/logOutBtn")).toBe(true);
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/deleteAccountBtn")).toBe(true);
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/signOutButton")).toBe(true);
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/loginBtn")).toBe(false);
    expect(isCrawlerUnsafeLabel("", "", "com.example.app:id/openSettings")).toBe(false);
  });

  test("allows sign-in and navigation labels", () => {
    expect(isCrawlerUnsafeLabel("Log in")).toBe(false);
    expect(isCrawlerUnsafeLabel("Sign in")).toBe(false);
    expect(isCrawlerUnsafeLabel("Cancel")).toBe(false);
    expect(isCrawlerUnsafeLabel("Отмена")).toBe(false);
    expect(isCrawlerUnsafeLabel()).toBe(false);
  });
});
