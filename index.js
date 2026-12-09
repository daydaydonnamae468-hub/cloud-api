
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const cloudinary = require('cloudinary').v2;

const app = express();

app.use(cors());
app.use(express.json({ limit: '20mb' }));

// Neon database connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Cloudinary configuration
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Upload image to Cloudinary
async function uploadImage(imageSource) {
  try {
    const result = await cloudinary.uploader.upload(imageSource, {
      folder: 'threadsync/products',
      resource_type: 'image',
    });

    return result.secure_url;
  } catch (err) {
    console.warn('Cloudinary upload failed:', err.message);

    if (imageSource && imageSource.startsWith('http')) {
      return imageSource;
    }

    throw err;
  }
}

// Health check
app.get('/', (req, res) => {
  res.send('ThreadSync Cloud API is running. Try /api/products');
});

// GET all products
app.get('/api/products', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.name, p.category_id, p.price, p.description, p.image_url,
             c.name AS category, COALESCE(i.quantity, 0) AS quantity
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN inventory i ON p.id = i.product_id
      ORDER BY p.id
    `);

    res.json(result.rows);
  } catch (err) {
    console.error('GET PRODUCTS ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET all categories
app.get('/api/categories', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name FROM categories ORDER BY id'
    );

    res.json(result.rows);
  } catch (err) {
    console.error('GET CATEGORIES ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST create category (TASK F)
app.post('/api/categories', async (req, res) => {
  const name = req.body.name?.trim();

  if (!name) {
    return res.status(400).json({
      error: 'Category name is required',
    });
  }

  try {
    const result = await pool.query(
      `INSERT INTO categories (name)
       VALUES ($1)
       RETURNING id, name`,
      [name]
    );

    res.status(201).json({
      success: true,
      category: result.rows[0],
    });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'This category already exists',
      });
    }

    console.error('CREATE CATEGORY ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST create product
app.post('/api/products', async (req, res) => {
  const { name, category_id, price, description, imageSource } = req.body;

  if (!name || price === undefined) {
    return res.status(400).json({
      error: 'name and price are required',
    });
  }

  let client;

  try {
    client = await pool.connect();

    await client.query('BEGIN');

    let image_url =
      'https://placehold.co/400x400/eeeeee/999999?text=No+Image';

    if (imageSource) {
      image_url = await uploadImage(imageSource);
    }

    const productRes = await client.query(
      `INSERT INTO products (name, category_id, price, description, image_url)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [name, category_id || null, price, description || null, image_url]
    );

    await client.query(
      'INSERT INTO inventory (product_id, quantity) VALUES ($1, 0)',
      [productRes.rows[0].id]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      id: productRes.rows[0].id,
      image_url,
    });
  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('ROLLBACK ERROR:', rollbackError.message);
      }
    }

    console.error('CREATE PRODUCT ERROR:', err);

    res.status(500).json({
      error: err.message,
    });
  } finally {
    if (client) {
      client.release();
    }
  }
});

// PUT edit product
app.put('/api/products/:id', async (req, res) => {
  const { id } = req.params;
  const { name, category_id, price, description, imageSource } = req.body;

  try {
    let image_url = null;

    if (imageSource) {
      image_url = await uploadImage(imageSource);
    }

    if (image_url) {
      await pool.query(
        `UPDATE products
         SET name=$1, category_id=$2, price=$3,
             description=$4, image_url=$5
         WHERE id=$6`,
        [name, category_id || null, price, description || null, image_url, id]
      );
    } else {
      await pool.query(
        `UPDATE products
         SET name=$1, category_id=$2, price=$3, description=$4
         WHERE id=$5`,
        [name, category_id || null, price, description || null, id]
      );
    }

    res.json({ success: true });
  } catch (err) {
    console.error('UPDATE PRODUCT ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// PATCH adjust product stock (TASK G)
app.patch('/api/products/:id/stock', async (req, res) => {
  const productId = Number(req.params.id);
  const { adjustment } = req.body;

  if (!Number.isInteger(productId) || productId <= 0) {
    return res.status(400).json({
      error: 'Invalid product ID',
    });
  }

  if (!Number.isInteger(adjustment) || adjustment === 0) {
    return res.status(400).json({
      error: 'Adjustment must be a non-zero whole number',
    });
  }

  let client;

  try {
    client = await pool.connect();

    await client.query('BEGIN');

    const result = await client.query(
      `SELECT quantity
       FROM inventory
       WHERE product_id = $1
       FOR UPDATE`,
      [productId]
    );

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');

      return res.status(404).json({
        error: 'Product inventory not found',
      });
    }

    const currentStock = Number(result.rows[0].quantity);
    const newStock = currentStock + adjustment;

    if (newStock < 0) {
      await client.query('ROLLBACK');

      return res.status(400).json({
        error: 'Stock cannot be negative',
        currentStock,
      });
    }

    await client.query(
      `UPDATE inventory
       SET quantity = $1
       WHERE product_id = $2`,
      [newStock, productId]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Stock adjusted successfully',
      productId,
      previousStock: currentStock,
      adjustment,
      newStock,
    });

  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('ROLLBACK ERROR:', rollbackError.message);
      }
    }

    console.error('STOCK ADJUSTMENT ERROR:', err);

    res.status(500).json({
      error: err.message,
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});

// DELETE product (TASK H)
app.delete('/api/products/:id', async (req, res) => {
  const productId = Number(req.params.id);

  if (!Number.isInteger(productId) || productId <= 0) {
    return res.status(400).json({
      error: 'Invalid product ID',
    });
  }

  let client;

  try {
    client = await pool.connect();

    await client.query('BEGIN');

    // Check if product exists
    const product = await client.query(
      'SELECT id FROM products WHERE id = $1',
      [productId]
    );

    if (product.rowCount === 0) {
      await client.query('ROLLBACK');

      return res.status(404).json({
        error: 'Product not found',
      });
    }

    // Check if product has existing orders
    const orderCheck = await client.query(
      `SELECT id
       FROM order_items
       WHERE product_id = $1
       LIMIT 1`,
      [productId]
    );

    if (orderCheck.rowCount > 0) {
      await client.query('ROLLBACK');

      return res.status(409).json({
        error: 'Cannot delete this product because it has existing orders.',
      });
    }

    // Delete inventory record first
    await client.query(
      'DELETE FROM inventory WHERE product_id = $1',
      [productId]
    );

    // Delete product
    await client.query(
      'DELETE FROM products WHERE id = $1',
      [productId]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Product deleted successfully',
      productId,
    });

  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('ROLLBACK ERROR:', rollbackError.message);
      }
    }

    console.error('DELETE PRODUCT ERROR:', err);

    res.status(500).json({
      error: err.message,
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});

// POST upload image
app.post('/api/upload-image', async (req, res) => {
  try {
    const { imageSource } = req.body;
    const url = await uploadImage(imageSource);

    res.json({ success: true, url });
  } catch (err) {
    console.error('UPLOAD IMAGE ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST online checkout
app.post('/api/store-checkout', async (req, res) => {
  const { cart, totalAmount } = req.body;
  let client;

  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const orderRes = await client.query(
      'INSERT INTO orders (total_amount, order_type) VALUES ($1, $2) RETURNING id',
      [totalAmount, 'online']
    );

    for (const item of cart) {
      await client.query(
        `INSERT INTO order_items
         (order_id, product_id, quantity, price_at_time)
         VALUES ($1, $2, $3, $4)`,
        [orderRes.rows[0].id, item.id, item.cartQuantity, item.price]
      );

      await client.query(
        'UPDATE inventory SET quantity = quantity - $1 WHERE product_id = $2',
        [item.cartQuantity, item.id]
      );
    }

    await client.query('COMMIT');

    res.json({ success: true });
  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('ROLLBACK ERROR:', rollbackError.message);
      }
    }

    console.error('STORE CHECKOUT ERROR:', err);
    res.status(500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

// POST sync sales (local to cloud)
app.post('/api/sync-sales', async (req, res) => {
  const { local_order_id, total_amount, items } = req.body;
  let client;

  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const orderRes = await client.query(
      `INSERT INTO orders (total_amount, order_type, sync_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (sync_id) DO NOTHING
       RETURNING id`,
      [total_amount, 'pos', local_order_id]
    );

    if (orderRes.rowCount === 0) {
      await client.query('COMMIT');

      return res.json({
        success: true,
        message: 'Already synced',
      });
    }

    const orderId = orderRes.rows[0].id;

    for (const item of items) {
      await client.query(
        `INSERT INTO order_items
         (order_id, product_id, quantity, price_at_time)
         VALUES ($1, $2, $3, $4)`,
        [orderId, item.product_id, item.quantity, item.price_at_time]
      );

      await client.query(
        'UPDATE inventory SET quantity = quantity - $1 WHERE product_id = $2',
        [item.quantity, item.product_id]
      );
    }

    await client.query('COMMIT');

    res.json({ success: true });
  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('ROLLBACK ERROR:', rollbackError.message);
      }
    }

    console.error('SYNC SALES ERROR:', err);
    res.status(500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

// GET sync inventory
app.get('/api/sync-inventory', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.name, p.category_id, p.price, p.description, p.image_url,
             COALESCE(i.quantity, 0) AS quantity
      FROM products p
      LEFT JOIN inventory i ON p.id = i.product_id
      ORDER BY p.id
    `);

    res.json(result.rows);
  } catch (err) {
    console.error('SYNC INVENTORY ERROR:', err);
    res.status(500).json({ error: err.message });
  }
});

// Start server
const PORT = process.env.PORT || 3001;

app.listen(PORT, () => {
  console.log('ThreadSync Cloud API running on port ' + PORT);
});
