-- Rollback for: 20261019000000_marketplace_bid_payment_verification.sql
SET lock_timeout = '5s';

DROP FUNCTION IF EXISTS accept_username_bid(UUID, UUID, TEXT, TEXT, NUMERIC, TEXT, TEXT);

CREATE OR REPLACE FUNCTION accept_username_bid(
  p_listing_id        UUID,
  p_bid_id            UUID,
  p_seller_public_key TEXT
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_listing username_marketplace%ROWTYPE;
  v_bid     username_bids%ROWTYPE;
BEGIN
  SELECT * INTO v_listing
    FROM username_marketplace
   WHERE id = p_listing_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LISTING_NOT_FOUND: Listing % does not exist', p_listing_id;
  END IF;

  IF v_listing.status != 'active' THEN
    RAISE EXCEPTION 'LISTING_NOT_ACTIVE: Listing is in status "%"', v_listing.status;
  END IF;

  IF v_listing.seller_public_key != p_seller_public_key THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Caller is not the seller of this listing';
  END IF;

  SELECT * INTO v_bid
    FROM username_bids
   WHERE id = p_bid_id
     AND listing_id = p_listing_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'BID_NOT_FOUND: Bid % does not exist on this listing', p_bid_id;
  END IF;

  IF v_bid.status != 'pending' THEN
    RAISE EXCEPTION 'BID_NOT_PENDING: Bid is in status "%"', v_bid.status;
  END IF;

  UPDATE username_bids
     SET status = 'accepted', updated_at = now()
   WHERE id = p_bid_id;

  UPDATE username_bids
     SET status = 'rejected', updated_at = now()
   WHERE listing_id = p_listing_id
     AND id != p_bid_id
     AND status = 'pending';

  UPDATE username_marketplace
     SET status           = 'sold',
         sold_at          = now(),
         buyer_public_key = v_bid.bidder_public_key,
         final_price      = v_bid.bid_amount,
         updated_at       = now()
   WHERE id = p_listing_id;

  UPDATE usernames
     SET public_key = v_bid.bidder_public_key
   WHERE username = v_listing.username;
END;
$$;

DROP INDEX IF EXISTS username_bids_accepted_payment_tx_unique;
DROP INDEX IF EXISTS username_marketplace_payment_tx_unique;

ALTER TABLE username_bids
  DROP COLUMN IF EXISTS payment_verified_at,
  DROP COLUMN IF EXISTS payment_tx_hash;

ALTER TABLE username_marketplace
  DROP COLUMN IF EXISTS payment_tx_hash;
