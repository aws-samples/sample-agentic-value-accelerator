// CloudFront Function (runtime cloudfront-js-2.0, event: viewer-request)
// Name: kyc-governance-demo-spa-router  (PROD dist E1Q6VO2AHA03JB / d34f241zukf5gh)
//
// This is the DEPLOYED source of truth for the prod viewer-request function.
// CloudFront allows only ONE viewer-request function per cache behavior, so the
// light Basic-Auth gate is folded in FRONT of the multi-app SPA routing.
//
// Deployed via CLI (CFN for the multi-console dist is managed elsewhere):
//   aws cloudfront update-function --name kyc-governance-demo-spa-router \
//     --if-match <ETag> --function-code fileb://this.js \
//     --function-config Comment="SPA router + basic-auth gate (prod)",Runtime=cloudfront-js-2.0
//   aws cloudfront publish-function --name kyc-governance-demo-spa-router --if-match <newETag>
//
// Credentials: NOT stored here. __BASIC_AUTH_B64__ below is a placeholder that the
// deploy step substitutes with base64("<user>:<password>") for the gate account.
// CloudFront Functions have no environment variables and cannot call Secrets Manager,
// so the value is necessarily inline in the PUBLISHED function -- but it does not have
// to be inline in version control, which is what this placeholder avoids. Substitute
// without putting the value in shell history, e.g.:
//
//   asm-exec -- sh -c 'sed "s|__BASIC_AUTH_B64__|$(printf %s "{{resolve:secretsmanager:kyc-demo/cf-basic-auth:SecretString:b64}}")|" \
//     cloudfront-spa-auth-function.js > /tmp/fn.js && aws cloudfront update-function --function-code fileb:///tmp/fn.js ...'
//
// If the placeholder is left unsubstituted the gate fails CLOSED: no Authorization
// header can match the literal string, so every request gets 401.
// TEST dist (d3r8o92vlqvocy) intentionally has NO gate — uses a separate function
// kyc-governance-demo-test-spa-router (routing only).

function handler(event) {
  var request = event.request;
  var headers = request.headers;

  // --- Light gate: HTTP Basic Auth ---
  var expected = "Basic __BASIC_AUTH_B64__";
  if (!headers.authorization || headers.authorization.value !== expected) {
    return {
      statusCode: 401,
      statusDescription: "Unauthorized",
      headers: {
        "www-authenticate": { value: 'Basic realm="KYC Governance Demo"' }
      }
    };
  }

  // --- Multi-app SPA path routing ---
  var uri = request.uri;
  if (uri.match(/\.\w+$/)) {
    return request; // static asset, pass through
  }
  var apps = ['/kyc/', '/trade/', '/claims/', '/mortgage/'];
  for (var i = 0; i < apps.length; i++) {
    if (uri.startsWith(apps[i]) || uri === apps[i].slice(0, -1)) {
      request.uri = apps[i] + 'index.html';
      return request;
    }
  }
  request.uri = '/index.html';
  return request;
}
