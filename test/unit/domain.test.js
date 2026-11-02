import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isIPv4, ipv4Kind, isValidHostname, isLikelyBareDomain, rootDomain, isSameSite, isPrivateHost, splitHostPort } from '../../src/core/domain.js';

test('IPv4', () => {
  assert.equal(isIPv4('10.0.0.1'), true);
  assert.equal(isIPv4('256.0.0.1'), false);
  assert.equal(isIPv4('01.0.0.1'), false);
  assert.equal(isIPv4('1.2.3'), false);
  assert.equal(ipv4Kind('172.16.0.1'), 'private');
  assert.equal(ipv4Kind('172.32.0.1'), 'public');
  assert.equal(ipv4Kind('100.127.255.255'), 'cgnat');
  assert.equal(ipv4Kind('169.254.1.1'), 'linklocal');
  assert.equal(ipv4Kind('127.0.0.1'), 'loopback');
  assert.equal(ipv4Kind('x'), null);
});

test('主机名', () => {
  assert.equal(isValidHostname('api.target.com'), true);
  assert.equal(isValidHostname('intranet'), true);
  assert.equal(isValidHostname('-bad.com'), false);
  assert.equal(isValidHostname('a.1'), false);
  assert.equal(isValidHostname('a_b.com'), false);
});

test('裸域名判断', () => {
  assert.equal(isLikelyBareDomain('target.com'), true);
  assert.equal(isLikelyBareDomain('api.target.cn'), true);
  assert.equal(isLikelyBareDomain('lang.de'), false);
  assert.equal(isLikelyBareDomain('shop.target.de'), true);
  assert.equal(isLikelyBareDomain('e.target.value'), false);
  assert.equal(isLikelyBareDomain('Target.com'), false);
});

test('根域名', () => {
  assert.equal(rootDomain('a.b.target.com'), 'target.com');
  assert.equal(rootDomain('www.target.com.cn'), 'target.com.cn');
  assert.equal(rootDomain('x.gd.cn'), 'x.gd.cn');
  assert.equal(rootDomain('a.b.target.co.uk'), 'target.co.uk');
  assert.equal(rootDomain('foo.github.io'), 'foo.github.io');
  assert.equal(rootDomain('x.acct.blob.core.windows.net'), 'acct.blob.core.windows.net');
  assert.equal(rootDomain('10.0.0.1'), '10.0.0.1');
  assert.equal(rootDomain('localhost'), 'localhost');
  assert.equal(isSameSite('api.target.com', 'www.target.com'), true);
  assert.equal(isSameSite('a.github.io', 'b.github.io'), false);
});

test('内网主机', () => {
  assert.equal(isPrivateHost('localhost'), true);
  assert.equal(isPrivateHost('db.internal'), true);
  assert.equal(isPrivateHost('192.168.0.1'), true);
  assert.equal(isPrivateHost('target.com'), false);
});

test('splitHostPort', () => {
  assert.deepEqual(splitHostPort('a.com:8080'), { host: 'a.com', port: '8080' });
  assert.deepEqual(splitHostPort('a.com'), { host: 'a.com', port: '' });
});
