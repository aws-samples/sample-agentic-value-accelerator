"""
JWT Token Validator for Amazon Cognito integration.

This module handles JWT token validation including cryptographic signature
verification (RS256 against the Cognito User Pool JWKS), expiration checking,
and audience/issuer claims validation against Amazon Cognito tokens.

Security note:
    ``verify_signature`` performs a real RS256 signature check using the public
    key from the JWKS that matches the token's ``kid`` header. A token whose
    signature does not verify against a trusted key is rejected. The ``none``
    algorithm is always rejected.
"""

import json
import os
import time
import logging
from typing import Dict, Any, Optional
from datetime import datetime, timedelta
import base64

# Configure logging
logger = logging.getLogger()

# Cognito User Pools sign ID/access tokens with RS256. We explicitly allow only
# asymmetric RS* algorithms so a token cannot be downgraded to 'none' or to an
# HMAC algorithm (which would let an attacker sign with the public key as secret).
ALLOWED_ALGORITHMS = {"RS256", "RS384", "RS512"}


class TokenValidationError(Exception):
    """Base exception for token validation errors"""
    pass


class JWKSFetchError(TokenValidationError):
    """Exception raised when JWKS fetching fails"""
    pass


class SignatureVerificationError(TokenValidationError):
    """Exception raised when signature verification fails"""
    pass


class TokenExpiredError(TokenValidationError):
    """Exception raised when token has expired"""
    pass


class InvalidAudienceError(TokenValidationError):
    """Exception raised when token audience is invalid"""
    pass


class InvalidIssuerError(TokenValidationError):
    """Exception raised when token issuer is invalid"""
    pass


def decode_jwt_payload(token: str) -> Dict[str, Any]:
    """
    Decode JWT payload without verification (for claims extraction).
    
    Args:
        token: JWT token string
        
    Returns:
        Decoded payload as dictionary
        
    Raises:
        TokenValidationError: If token format is invalid
    """
    try:
        # JWT format: header.payload.signature
        parts = token.split('.')
        if len(parts) != 3:
            raise TokenValidationError(f"Invalid JWT format: expected 3 parts, got {len(parts)}")
        
        # Decode payload (second part)
        payload_encoded = parts[1]
        
        # Add padding if needed (JWT uses base64url encoding without padding)
        padding = 4 - (len(payload_encoded) % 4)
        if padding != 4:
            payload_encoded += '=' * padding
        
        # Decode from base64
        payload_bytes = base64.urlsafe_b64decode(payload_encoded)
        payload = json.loads(payload_bytes.decode('utf-8'))
        
        logger.debug(f"Decoded JWT payload: {payload}")
        return payload
        
    except (ValueError, json.JSONDecodeError) as e:
        logger.error(f"Failed to decode JWT payload: {e}")
        raise TokenValidationError(f"Invalid JWT payload: {e}")


def fetch_jwks(jwks_url: str) -> Dict[str, Any]:
    """
    Fetch JSON Web Key Set (JWKS) from the Amazon Cognito User Pool.

    Args:
        jwks_url: URL of the JWKS endpoint
        
    Returns:
        JWKS document containing public keys
        
    Raises:
        JWKSFetchError: If fetching JWKS fails
    """
    try:
        # Import requests here to avoid dependency issues during testing
        import requests
        
        logger.info(f"Fetching JWKS from: {jwks_url}")
        
        response = requests.get(jwks_url, timeout=10)
        response.raise_for_status()
        
        jwks = response.json()
        logger.debug(f"Successfully fetched JWKS with {len(jwks.get('keys', []))} keys")
        
        return jwks
        
    except ImportError:
        logger.error("requests library not available")
        raise JWKSFetchError("requests library not installed")
        
    except requests.exceptions.RequestException as e:
        logger.error(f"Failed to fetch JWKS: {e}")
        raise JWKSFetchError(f"Failed to fetch JWKS from {jwks_url}: {e}")
        
    except json.JSONDecodeError as e:
        logger.error(f"Invalid JWKS response: {e}")
        raise JWKSFetchError(f"Invalid JWKS response: {e}")


def get_jwks_cached(jwks_url: str, cache_duration: int = 3600) -> Dict[str, Any]:
    """
    Fetch JWKS with caching to reduce API calls.
    
    Args:
        jwks_url: URL of the JWKS endpoint
        cache_duration: Cache duration in seconds (default: 1 hour)
        
    Returns:
        JWKS document
        
    Note:
        This uses a simple in-memory cache. For production, consider using
        a more robust caching mechanism like Redis or DynamoDB.
    """
    # Simple in-memory cache (Lambda container reuse)
    if not hasattr(get_jwks_cached, 'cache'):
        get_jwks_cached.cache = {}
    
    cache_key = jwks_url
    now = time.time()
    
    # Check if cached and not expired
    if cache_key in get_jwks_cached.cache:
        cached_jwks, cached_time = get_jwks_cached.cache[cache_key]
        if now - cached_time < cache_duration:
            logger.debug("Using cached JWKS")
            return cached_jwks
    
    # Fetch fresh JWKS
    jwks = fetch_jwks(jwks_url)
    get_jwks_cached.cache[cache_key] = (jwks, now)
    
    return jwks


def _decode_jwt_header(token: str) -> Dict[str, Any]:
    """Decode (without verifying) the JWT header segment."""
    parts = token.split('.')
    if len(parts) != 3:
        raise SignatureVerificationError("Invalid JWT format: must have 3 parts")

    header_encoded = parts[0]
    padding = 4 - (len(header_encoded) % 4)
    if padding != 4:
        header_encoded += '=' * padding

    try:
        header_bytes = base64.urlsafe_b64decode(header_encoded)
        return json.loads(header_bytes.decode('utf-8'))
    except Exception as e:
        raise SignatureVerificationError(f"Invalid JWT header: {e}")


def verify_signature(token: str, jwks: Dict[str, Any]) -> bool:
    """
    Cryptographically verify a JWT's RS256 signature against the JWKS.

    The function locates the signing key in the JWKS by the token's ``kid``
    header, reconstructs the RSA public key, and verifies the signature over
    ``header.payload`` using that key. This is a real verification — a token
    with a forged or mismatched signature is rejected.

    Args:
        token: JWT token string
        jwks: JWKS document containing the User Pool's public keys

    Returns:
        True if the signature is valid

    Raises:
        SignatureVerificationError: If verification fails for any reason
            (unknown kid, disallowed algorithm, bad signature, missing deps).
    """
    try:
        import jwt
        from jwt.algorithms import RSAAlgorithm
    except ImportError as e:  # pragma: no cover - dependency guard
        # Fail CLOSED: without a crypto library we cannot trust any token.
        logger.error("PyJWT/cryptography not available; refusing to validate token")
        raise SignatureVerificationError(
            "JWT verification libraries (PyJWT, cryptography) are required"
        ) from e

    header = _decode_jwt_header(token)
    logger.debug(f"JWT header: {header}")

    alg = header.get('alg')
    if not alg:
        raise SignatureVerificationError("Missing algorithm in JWT header")
    # Cognito signs RS256; reject anything else (and never 'none').
    if alg not in ALLOWED_ALGORITHMS:
        raise SignatureVerificationError(
            f"Algorithm '{alg}' is not allowed (expected one of {sorted(ALLOWED_ALGORITHMS)})"
        )

    kid = header.get('kid')
    if not kid:
        raise SignatureVerificationError("Missing 'kid' in JWT header")

    # Find the JWKS entry whose kid matches the token header.
    key_entry = None
    for key in jwks.get('keys', []):
        if key.get('kid') == kid:
            key_entry = key
            break

    if key_entry is None:
        raise SignatureVerificationError(
            f"No matching key for kid '{kid}' in JWKS"
        )

    try:
        public_key = RSAAlgorithm.from_jwk(json.dumps(key_entry))
    except Exception as e:
        raise SignatureVerificationError(f"Failed to load public key from JWKS: {e}")

    try:
        # Verify ONLY the signature + alg here. Audience/issuer/expiry are
        # validated explicitly by the other functions so their dedicated
        # errors (InvalidAudienceError, etc.) are surfaced to callers.
        jwt.decode(
            token,
            key=public_key,
            algorithms=sorted(ALLOWED_ALGORITHMS),
            options={
                "verify_signature": True,
                "verify_aud": False,
                "verify_iss": False,
                "verify_exp": False,
            },
        )
    except jwt.InvalidSignatureError as e:
        raise SignatureVerificationError(f"Signature verification failed: {e}")
    except jwt.PyJWTError as e:
        raise SignatureVerificationError(f"Token could not be verified: {e}")

    logger.info("Signature verification passed (RS256 / JWKS)")
    return True


def check_expiration(token_payload: Dict[str, Any], clock_skew: int = 300) -> bool:
    """
    Check if token has expired.
    
    Args:
        token_payload: Decoded JWT payload
        clock_skew: Allowed clock skew in seconds (default: 5 minutes)
        
    Returns:
        True if token is not expired
        
    Raises:
        TokenExpiredError: If token has expired
    """
    try:
        exp = token_payload.get('exp')
        if not exp:
            logger.error("Token missing 'exp' claim")
            raise TokenExpiredError("Token missing expiration claim")
        
        # Get current time
        now = int(time.time())
        
        # Check expiration with clock skew tolerance
        if now > (exp + clock_skew):
            exp_time = datetime.fromtimestamp(exp).isoformat()
            logger.error(f"Token expired at {exp_time}")
            raise TokenExpiredError(f"Token expired at {exp_time}")
        
        # Log time until expiration
        time_until_exp = exp - now
        logger.debug(f"Token valid for {time_until_exp} more seconds")
        
        return True
        
    except TokenExpiredError:
        raise
    except Exception as e:
        logger.error(f"Error checking expiration: {e}")
        raise TokenValidationError(f"Failed to check expiration: {e}")


def validate_audience(token_payload: Dict[str, Any], expected_audience: str) -> bool:
    """
    Validate token audience claim.
    
    Cognito token shapes:
        - ID tokens carry the App Client ID in the ``aud`` claim.
        - Access tokens have no ``aud``; they carry it in ``client_id`` instead.
      Both are accepted and compared against ``expected_audience`` (the App
      Client ID), so the same validator works for either token type.

    Args:
        token_payload: Decoded JWT payload
        expected_audience: Expected audience value (the Cognito App Client ID)

    Returns:
        True if audience is valid

    Raises:
        InvalidAudienceError: If audience doesn't match
    """
    try:
        # Cognito access tokens use 'client_id' instead of 'aud'.
        aud = token_payload.get('aud') or token_payload.get('client_id')
        if not aud:
            logger.error("Token missing 'aud'/'client_id' claim")
            raise InvalidAudienceError("Token missing audience claim")

        # Audience can be a string or array in the token.
        audiences = [aud] if isinstance(aud, str) else aud

        # expected_audience may be a comma-separated list of allowed App Client
        # IDs. This lets one API accept tokens from more than one client — e.g.
        # the SPA client (direct user calls) AND the authorization-code client
        # used by the agent's 3-legged delegated-access flow.
        allowed = [a.strip() for a in expected_audience.split(",") if a.strip()]

        if not any(a in audiences for a in allowed):
            logger.error(f"Invalid audience. Expected one of: {allowed}, Got: {audiences}")
            raise InvalidAudienceError(f"Invalid audience: {audiences}")

        logger.debug(f"Audience validation passed (matched one of {allowed})")
        return True
        
    except InvalidAudienceError:
        raise
    except Exception as e:
        logger.error(f"Error validating audience: {e}")
        raise TokenValidationError(f"Failed to validate audience: {e}")


def validate_issuer(token_payload: Dict[str, Any], expected_issuer: str) -> bool:
    """
    Validate token issuer claim.
    
    For Amazon Cognito the issuer is the User Pool URL:
        https://cognito-idp.{region}.amazonaws.com/{userPoolId}

    The ``iss`` claim must match ``expected_issuer`` exactly (a trailing slash
    on either side is tolerated, since some IdPs add one).

    Args:
        token_payload: Decoded JWT payload
        expected_issuer: Expected issuer value (Cognito User Pool issuer URL)

    Returns:
        True if issuer is valid

    Raises:
        InvalidIssuerError: If issuer doesn't match
    """
    try:
        iss = token_payload.get('iss')
        if not iss:
            logger.error("Token missing 'iss' claim")
            raise InvalidIssuerError("Token missing issuer claim")

        # Exact match, tolerating a single trailing slash on either value.
        if iss.rstrip('/') == expected_issuer.rstrip('/'):
            logger.debug(f"Issuer validation passed: {iss}")
            return True

        logger.error(f"Invalid issuer. Expected: {expected_issuer}, Got: {iss}")
        raise InvalidIssuerError(f"Invalid issuer: {iss}")
        
    except InvalidIssuerError:
        raise
    except Exception as e:
        logger.error(f"Error validating issuer: {e}")
        raise TokenValidationError(f"Failed to validate issuer: {e}")


def validate_token(token: str, jwks_url: str = None, expected_audience: str = None, 
                   expected_issuer: str = None) -> Dict[str, Any]:
    """
    Validate JWT token completely.
    
    This performs all validation steps:
    1. Decode payload
    2. Fetch JWKS
    3. Verify signature
    4. Check expiration
    5. Validate audience
    6. Validate issuer
    
    Args:
        token: JWT token string
        jwks_url: URL of the JWKS endpoint (uses JWKS_URL env var if not provided)
        expected_audience: Expected audience value (uses TOKEN_AUDIENCE env var if not provided)
        expected_issuer: Expected issuer value (uses TOKEN_ISSUER env var if not provided)
        
    Returns:
        Decoded and validated token payload
        
    Raises:
        TokenValidationError: If any validation step fails
    """
    import os
    
    logger.info("Starting token validation")
    
    # Get configuration from environment variables if not provided
    if jwks_url is None:
        jwks_url = os.environ.get('JWKS_URL')
        if not jwks_url:
            raise TokenValidationError("JWKS_URL not provided and not found in environment")
    
    if expected_audience is None:
        expected_audience = os.environ.get('TOKEN_AUDIENCE')
        if not expected_audience:
            raise TokenValidationError("TOKEN_AUDIENCE not provided and not found in environment")
    
    if expected_issuer is None:
        expected_issuer = os.environ.get('TOKEN_ISSUER')
        if not expected_issuer:
            raise TokenValidationError("TOKEN_ISSUER not provided and not found in environment")
    
    logger.debug(f"Using JWKS URL: {jwks_url}")
    logger.debug(f"Expected audience: {expected_audience}")
    logger.debug(f"Expected issuer: {expected_issuer}")
    
    # Step 1: Decode payload
    payload = decode_jwt_payload(token)
    
    # Step 2: Fetch JWKS
    jwks = get_jwks_cached(jwks_url)
    
    # Step 3: Verify signature
    verify_signature(token, jwks)
    
    # Step 4: Check expiration
    check_expiration(payload)
    
    # Step 5: Validate audience
    validate_audience(payload, expected_audience)
    
    # Step 6: Validate issuer
    validate_issuer(payload, expected_issuer)
    
    logger.info("Token validation successful")
    return payload


def get_user_claims(token_payload: Dict[str, Any]) -> Dict[str, Any]:
    """
    Extract user claims from validated token payload.
    
    Supports Amazon Cognito token claim names:
    - email: present on ID tokens (and access tokens when a mapping exposes it);
      falls back to ``username`` / ``cognito:username`` for access tokens.
    - groups: ``cognito:groups`` (used for RBAC).

    Args:
        token_payload: Validated JWT payload

    Returns:
        Dictionary containing user information:
        - email: User email address (or username if email is absent)
        - name: User full name
        - sub: Subject (user ID)
        - groups: User groups (if available)
    """
    # Cognito: email on ID tokens; access tokens expose username instead.
    email = (
        token_payload.get('email') or
        token_payload.get('username') or
        token_payload.get('cognito:username') or
        ''
    )

    claims = {
        'email': email,
        'name': token_payload.get('name', ''),
        'sub': token_payload.get('sub', ''),
        'groups': token_payload.get('cognito:groups', token_payload.get('groups', []))
    }
    
    logger.debug(f"Extracted user claims: email={claims['email']}, name={claims['name']}")
    return claims
