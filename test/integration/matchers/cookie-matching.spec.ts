import _ from 'lodash';
import * as net from 'net';
import { getLocal } from "../../..";
import { expect, isNode } from "../../test-utils";
import request from 'request-promise-native';

const requestWithCookies = async (url: string, ...cookies: string[]) => {
    if (isNode) {
        const cookieJar = request.jar();

        _.forEach(cookies, (cookieString) => {
            const cookie = request.cookie(cookieString)!;
            cookieJar.setCookie(cookie, url);
        });

        return request({ uri: url, jar: cookieJar });
    } else {
        const existingCookies = document.cookie.split('; ');
        _.forEach(existingCookies, (cookie) => {
            const [key] = cookie.split('=');
            document.cookie = `${key}=`; // Blank the value of all existing cookies
        });
        _.forEach(cookies, (cookie) => document.cookie = cookie);

        const response = await fetch(url, { credentials: 'include' });
        return await response.text();
    }
};

describe("Cookie matching", function () {
    let server = getLocal({ cors: false });

    beforeEach(() => server.start());
    afterEach(() => server.stop());

    beforeEach(() => {
        const headers: _.Dictionary<string> = isNode ? {} : {
            // Can't just use 'A-C-A-O: *', because fetch will refuse to expose
            // the response unless the server specificly confirms the origin.
            'Access-Control-Allow-Origin': window.origin,
            'Access-Control-Allow-Credentials': 'true'
        };

        return Promise.all([
            server.forGet("/")
                .withCookie({"supercookie": "yummi"})
                .always()
                .thenReply(200, "matched cookie", headers),
            server.forGet("/")
                .withCookie({"session": "YWJjZA=="})
                .always()
                .thenReply(200, "matched session cookie", headers),
            server.forGet("/")
                .withCookie({"unpadded": "YWJjZA"})
                .always()
                .thenReply(200, "matched unpadded cookie", headers),
            server.forGet("/")
                .withCookie({"first": "1", "second": "2"})
                .always()
                .thenReply(200, "matched both cookies", headers),
            server.forGet("/")
                .always()
                .thenReply(200, "did not match cookie", headers)
        ]);
    });

    it("should match requests with the matching cookie", async () => {
        const body = await requestWithCookies(server.url, 'supercookie=yummi');
        expect(body).to.equal("matched cookie");
    });

    it("should match requests with the matching cookie when multiple cookies are present", async () => {
        const body = await requestWithCookies(server.url,
            'supercookie=yummi',
            'megacookie=delicious'
        );
        expect(body).to.equal("matched cookie");
    });

    it("should match cookies with an equals sign in the value", async () => {
        const body = await requestWithCookies(server.url, 'session=YWJjZA==');
        expect(body).to.equal("matched session cookie");
    });

    it("should not match cookies whose value continues after an equals sign", async () => {
        const body = await requestWithCookies(server.url, 'unpadded=YWJjZA==');
        expect(body).to.equal("did not match cookie");
    });

    it("should match requests including all of multiple given cookies", async () => {
        const body = await requestWithCookies(server.url,
            'second=2',
            'megacookie=delicious',
            'first=1'
        );
        expect(body).to.equal("matched both cookies");
    });

    it("should not match requests including only some of multiple given cookies", async () => {
        const body = await requestWithCookies(server.url, 'first=1', 'second=3');
        expect(body).to.equal("did not match cookie");
    });

    it("should not match requests when cookie has a different value", async () => {
        const body= await requestWithCookies(server.url,
            'megacookie=delicious; supercookie=delicious',
        );
        expect(body).to.equal('did not match cookie');
    });

    it("should not match requests when no cookies are present", async () => {
        const body = await requestWithCookies(server.url);
        expect(body).to.equal('did not match cookie');
    });

    if (isNode) {
        it("should match requests with multiple Cookie headers", async () => {
            const response = await new Promise<string>((resolve, reject) => {
                const socket = net.connect(server.port, '127.0.0.1', () => {
                    socket.write(
                        'GET / HTTP/1.1\r\n' +
                        `Host: localhost:${server.port}\r\n` +
                        'Cookie: first=1\r\n' +
                        'Cookie: second=2\r\n' +
                        'Connection: close\r\n' +
                        '\r\n'
                    );
                });
                let data = '';
                socket.setEncoding('utf8');
                socket.on('data', chunk => { data += chunk; });
                socket.on('end', () => resolve(data));
                socket.on('error', reject);
            });

            expect(response).to.include('200 OK');
            expect(response).to.include('matched both cookies');
        });
    }
});
