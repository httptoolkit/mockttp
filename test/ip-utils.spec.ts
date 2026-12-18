import { isLocalhostAddress, normalizeIP } from "../src/util/ip-utils";
import { expect } from "./test-utils";

describe("IP utils", () => {

    it("recognizes localhost hostnames case-insensitively", () => {
        expect(isLocalhostAddress('localhost')).to.equal(true);
        expect(isLocalhostAddress('LOCALHOST')).to.equal(true);
        expect(isLocalhostAddress('foo.LocalHost')).to.equal(true);
        expect(isLocalhostAddress('localhost.')).to.equal(true);
        expect(isLocalhostAddress('notlocalhost')).to.equal(false);
        expect(isLocalhostAddress('localhost.example.com')).to.equal(false);
    });

    it("recognizes IPv4-mapped localhost addresses case-insensitively", () => {
        expect(normalizeIP('::FFFF:127.0.0.1')).to.equal('127.0.0.1');
        expect(isLocalhostAddress('::FFFF:127.0.0.1')).to.equal(true);
        expect(isLocalhostAddress('::1')).to.equal(true);
        expect(isLocalhostAddress('192.168.0.1')).to.equal(false);
        expect(isLocalhostAddress(null)).to.equal(false);
        expect(isLocalhostAddress(undefined)).to.equal(false);
    });

});
