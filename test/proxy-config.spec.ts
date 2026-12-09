import { expect } from './test-utils';
import { matchesNoProxy } from '../src/rules/proxy-config';

describe("No-proxy parsing", () => {
    it("should not match an empty array", () => {
        expect(
            matchesNoProxy("example.com", 80, [])
        ).to.equal(false);
    });

    it("should not match an unrelated URL", () => {
        expect(
            matchesNoProxy("example.com", 80, ["google.com"])
        ).to.equal(false);
    });

    it("should not match an unrelated suffix", () => {
        expect(
            matchesNoProxy("example.com", 80, ["ple.com"])
        ).to.equal(false);
    });

    it("should match an exact match", () => {
        expect(
            matchesNoProxy("example.com", 80, ["example.com"])
        ).to.equal(true);
    });

    it("should match an exact match, ignoring leading dots", () => {
        expect(
            matchesNoProxy("example.com", 80, [".example.com"])
        ).to.equal(true);
    });

    it("should match an exact match, ignoring leading wildcards", () => {
        expect(
            matchesNoProxy("example.com", 80, ["*.example.com"])
        ).to.equal(true);
    });

    it("should match a subdomain", () => {
        expect(
            matchesNoProxy("subdomain.example.com", 80, ["example.com"])
        ).to.equal(true);
    });

    it("should match all ports if not specified", () => {
        expect(
            matchesNoProxy("example.com", 80, ["example.com"])
        ).to.equal(true);
    });

    it("should match specific port if specified", () => {
        expect(
            matchesNoProxy("example.com", 443, ["example.com:443"])
        ).to.equal(true);
    });

    it("should not match all ports if different port is specified", () => {
        expect(
            matchesNoProxy("example.com", 443, ["example.com:80"])
        ).to.equal(false);
    });

    it("should match IP addresses", () => {
        expect(
            matchesNoProxy("127.0.0.1", 80, ["127.0.0.1"])
        ).to.equal(true);
    });

    it("should not resolve IP addresses", () => {
        expect(
            matchesNoProxy("localhost", 80, ["127.0.0.1"])
        ).to.equal(false);
    });

    it("should ignore empty or whitespace-only entries", () => {
        expect(
            matchesNoProxy("example.com", 80, [""])
        ).to.equal(false);
        expect(
            matchesNoProxy("example.com", 80, ["   "])
        ).to.equal(false);
    });

    it("should match wildcard entry", () => {
        expect(
            matchesNoProxy("example.com", 80, ["*"])
        ).to.equal(true);
    });

    it("should not match unrelated hosts against an IPv6 address", () => {
        expect(
            matchesNoProxy("example.com", 80, ["::1"])
        ).to.equal(false);
        expect(
            matchesNoProxy("example.com", 80, ["[::1]"])
        ).to.equal(false);
        expect(
            matchesNoProxy("example.com", 8080, ["[::1]:8080"])
        ).to.equal(false);
    });

    it("should match IPv6 addresses with or without brackets", () => {
        expect(
            matchesNoProxy("::1", 80, ["::1"])
        ).to.equal(true);
        expect(
            matchesNoProxy("[::1]", 80, ["::1"])
        ).to.equal(true);
        expect(
            matchesNoProxy("::1", 80, ["[::1]"])
        ).to.equal(true);
        expect(
            matchesNoProxy("[::1]", 80, ["[::1]"])
        ).to.equal(true);
    });

    it("should match bracketed IPv6 addresses with a port", () => {
        expect(
            matchesNoProxy("[::1]", 8080, ["[::1]:8080"])
        ).to.equal(true);
        expect(
            matchesNoProxy("::1", 8080, ["[::1]:8080"])
        ).to.equal(true);
        expect(
            matchesNoProxy("[::1]", 80, ["[::1]:8080"])
        ).to.equal(false);
    });
});