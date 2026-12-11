"""
Unit tests for defense-in-depth qty validation in the order Lambdas.

These tests assert that create_order and update_order reject invalid
quantities (non-positive, non-integer, and qty >= 100) with an HTTP 400,
while valid quantities (1..99) pass validation and reach DynamoDB.

DynamoDB is mocked (the module-level `table` object is patched) so that no
AWS access is required.
"""

import unittest
import json
import sys
import os
from unittest.mock import MagicMock, patch

# Add backend/src/lambdas to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '../../backend/src/lambdas'))

import create_order
import update_order


def _make_create_event(qty):
    """Build a minimal API Gateway event for create_order with the given qty."""
    return {
        'requestContext': {
            'authorizer': {
                'userEmail': 'user@example.com',
                'userId': 'user-123',
                'authTime': '0'
            }
        },
        'body': json.dumps({
            'order_id': 'ORD-TEST',
            'order_date': '2026-01-01',
            'item_name': 'Test Widget',
            'qty': qty,
            'status': 'pending'
        })
    }


def _make_update_event(qty):
    """Build a minimal API Gateway event for update_order with the given qty."""
    return {
        'requestContext': {
            'authorizer': {
                'userEmail': 'user@example.com',
                'userId': 'user-123',
                'authTime': '0'
            }
        },
        'body': json.dumps({
            'order_id': 'ORD-TEST',
            'qty': qty
        })
    }


class TestCreateOrderQtyValidation(unittest.TestCase):
    """qty validation on the create (POST) path."""

    def test_qty_100_rejected(self):
        """qty == 100 is rejected with HTTP 400 and does not write to DynamoDB."""
        mock_table = MagicMock()
        with patch.object(create_order, 'table', mock_table):
            response = create_order.lambda_handler(_make_create_event(100), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be less than 100')
        mock_table.put_item.assert_not_called()

    def test_qty_150_rejected(self):
        """qty == 150 is rejected with HTTP 400 and does not write to DynamoDB."""
        mock_table = MagicMock()
        with patch.object(create_order, 'table', mock_table):
            response = create_order.lambda_handler(_make_create_event(150), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be less than 100')
        mock_table.put_item.assert_not_called()

    def test_qty_1_to_99_accepted(self):
        """qty in 1..99 passes validation and reaches DynamoDB (HTTP 201)."""
        for qty in (1, 50, 99):
            mock_table = MagicMock()
            with patch.object(create_order, 'table', mock_table):
                response = create_order.lambda_handler(_make_create_event(qty), None)
            self.assertEqual(response['statusCode'], 201, f"qty={qty} should be accepted")
            mock_table.put_item.assert_called_once()

    def test_qty_zero_rejected(self):
        """qty == 0 is rejected as non-positive."""
        mock_table = MagicMock()
        with patch.object(create_order, 'table', mock_table):
            response = create_order.lambda_handler(_make_create_event(0), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be a positive integer')
        mock_table.put_item.assert_not_called()

    def test_qty_negative_rejected(self):
        """A negative qty is rejected as non-positive."""
        mock_table = MagicMock()
        with patch.object(create_order, 'table', mock_table):
            response = create_order.lambda_handler(_make_create_event(-5), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be a positive integer')
        mock_table.put_item.assert_not_called()

    def test_qty_non_integer_rejected(self):
        """A non-integer qty (e.g. 5.5) is rejected."""
        mock_table = MagicMock()
        with patch.object(create_order, 'table', mock_table):
            response = create_order.lambda_handler(_make_create_event(5.5), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be a positive integer')
        mock_table.put_item.assert_not_called()


class TestUpdateOrderQtyValidation(unittest.TestCase):
    """qty validation on the update (PUT) path."""

    def test_qty_100_rejected(self):
        """qty == 100 is rejected with HTTP 400 and does not write to DynamoDB."""
        mock_table = MagicMock()
        with patch.object(update_order, 'table', mock_table):
            response = update_order.lambda_handler(_make_update_event(100), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be less than 100')
        mock_table.update_item.assert_not_called()

    def test_qty_150_rejected(self):
        """qty == 150 is rejected with HTTP 400 and does not write to DynamoDB."""
        mock_table = MagicMock()
        with patch.object(update_order, 'table', mock_table):
            response = update_order.lambda_handler(_make_update_event(150), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be less than 100')
        mock_table.update_item.assert_not_called()

    def test_qty_1_to_99_accepted(self):
        """qty in 1..99 passes validation and reaches DynamoDB (HTTP 200)."""
        for qty in (1, 50, 99):
            mock_table = MagicMock()
            mock_table.update_item.return_value = {'Attributes': {'order_id': 'ORD-TEST', 'qty': qty}}
            with patch.object(update_order, 'table', mock_table):
                response = update_order.lambda_handler(_make_update_event(qty), None)
            self.assertEqual(response['statusCode'], 200, f"qty={qty} should be accepted")
            mock_table.update_item.assert_called_once()

    def test_qty_zero_rejected(self):
        """qty == 0 is rejected as non-positive."""
        mock_table = MagicMock()
        with patch.object(update_order, 'table', mock_table):
            response = update_order.lambda_handler(_make_update_event(0), None)
        self.assertEqual(response['statusCode'], 400)
        self.assertEqual(json.loads(response['body'])['message'], 'qty must be a positive integer')
        mock_table.update_item.assert_not_called()


class TestValidateQtyHelper(unittest.TestCase):
    """Directly exercise the validate_qty helper shared by both Lambdas."""

    def test_boundary_99_valid(self):
        self.assertIsNone(create_order.validate_qty(99))
        self.assertIsNone(update_order.validate_qty(99))

    def test_boundary_100_invalid(self):
        self.assertEqual(create_order.validate_qty(100), 'qty must be less than 100')
        self.assertEqual(update_order.validate_qty(100), 'qty must be less than 100')

    def test_boolean_rejected(self):
        self.assertEqual(create_order.validate_qty(True), 'qty must be a positive integer')

    def test_string_integer_accepted(self):
        self.assertIsNone(create_order.validate_qty('42'))

    def test_string_non_integer_rejected(self):
        self.assertEqual(create_order.validate_qty('abc'), 'qty must be a positive integer')


if __name__ == '__main__':
    unittest.main()
