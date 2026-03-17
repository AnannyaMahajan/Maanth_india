import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { createServer as createViteServer } from 'vite';
import db from './src/db.ts';
import Stripe from 'stripe';
import dotenv from 'dotenv';

dotenv.config();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_mock', {
  apiVersion: '2025-01-27.acacia' as any,
});

async function startServer() {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"]
    }
  });

  const PORT = 3000;

  app.use(express.json());

  // --- Helper Functions ---
  const awardXP = (userId: string, amount: number) => {
    const user = db.prepare('SELECT xp, level, badges FROM users WHERE id = ?').get(userId) as any;
    if (!user) return;

    const newXP = user.xp + amount;
    let newLevel = user.level;

    // Simple level progression
    if (newXP >= 10000) newLevel = 'Expert';
    else if (newXP >= 5000) newLevel = 'Mentor';
    else if (newXP >= 2500) newLevel = 'Learner';
    else if (newXP >= 1000) newLevel = 'Beginner';

    db.prepare('UPDATE users SET xp = ?, level = ? WHERE id = ?').run(newXP, newLevel, userId);

    // Award badge on level up
    if (newLevel !== user.level) {
      try {
        const badges = JSON.parse(user.badges || '[]');
        const badgeName = `${newLevel} Badge`;
        if (!badges.includes(badgeName)) {
          badges.push(badgeName);
          db.prepare('UPDATE users SET badges = ? WHERE id = ?').run(JSON.stringify(badges), userId);
          
          sendNotification(userId, {
            type: 'achievement',
            title: 'New Level Reached!',
            message: `Congratulations! You are now a ${newLevel} and have earned the ${badgeName}!`,
            link: '/dashboard'
          });
        }
      } catch (e) {
        console.error('Error awarding badge:', e);
      }
    } else {
      sendNotification(userId, {
        type: 'achievement',
        title: 'XP Earned!',
        message: `You earned ${amount} XP!`,
        link: '/dashboard'
      });
    }
  };

  // --- API Routes ---

  // Users
  app.get('/api/users', (req, res) => {
    const users = db.prepare('SELECT * FROM users').all();
    res.json(users);
  });

  app.get('/api/users/:id', (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    res.json(user);
  });

  app.patch('/api/users/:id', (req, res) => {
    const { name, bio, skills_offered, skills_wanted, verified_skills, hourly_rate } = req.body;
    const userId = req.params.id;

    const updates: string[] = [];
    const params: any[] = [];

    if (name !== undefined) {
      updates.push('name = ?');
      params.push(name);
    }
    if (bio !== undefined) {
      updates.push('bio = ?');
      params.push(bio);
    }
    if (skills_offered !== undefined) {
      updates.push('skills_offered = ?');
      params.push(skills_offered);
    }
    if (skills_wanted !== undefined) {
      updates.push('skills_wanted = ?');
      params.push(skills_wanted);
    }
    if (verified_skills !== undefined) {
      updates.push('verified_skills = ?');
      params.push(verified_skills);
    }
    if (hourly_rate !== undefined) {
      updates.push('hourly_rate = ?');
      params.push(hourly_rate);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No updates provided' });
    }

    params.push(userId);
    const query = `UPDATE users SET ${updates.join(', ')} WHERE id = ?`;
    
    try {
      db.prepare(query).run(...params);
      const updatedUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      res.json(updatedUser);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Marketplace / Skills
  app.get('/api/marketplace', (req, res) => {
    const { category, search, type } = req.query;
    let query = 'SELECT * FROM users WHERE 1=1';
    const params: any[] = [];

    if (search) {
      query += ' AND (name LIKE ? OR bio LIKE ? OR skills_offered LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (type === 'free') {
      query += ' AND hourly_rate = 0';
    } else if (type === 'paid') {
      query += ' AND hourly_rate > 0';
    }

    const users = db.prepare(query).all(...params);
    res.json(users);
  });

  // Bookings
  app.get('/api/bookings/:userId', (req, res) => {
    const { userId } = req.params;
    const bookings = db.prepare(`
      SELECT b.*, u.id as other_id, u.name as other_name, u.avatar as other_avatar
      FROM bookings b
      JOIN users u ON (b.teacher_id = u.id OR b.student_id = u.id)
      WHERE (b.teacher_id = ? OR b.student_id = ?) AND u.id != ?
      ORDER BY b.start_time ASC
    `).all(userId, userId, userId);
    res.json(bookings);
  });

  app.post('/api/bookings', (req, res) => {
    const { teacher_id, student_id, skill_id, start_time, end_time, price } = req.body;
    const id = `book_${Date.now()}`;
    db.prepare(`
      INSERT INTO bookings (id, teacher_id, student_id, skill_id, start_time, end_time, price, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, teacher_id, student_id, skill_id, start_time, end_time, price, 'confirmed');

    // Send notification to teacher
    sendNotification(teacher_id, {
      type: 'booking',
      title: 'New Booking Confirmed',
      message: `A student has booked a session with you.`,
      link: '/dashboard'
    });

    res.json({ id, status: 'confirmed' });
  });

  app.patch('/api/bookings/:id', (req, res) => {
    const { status } = req.body;
    const bookingId = req.params.id;
    
    db.prepare('UPDATE bookings SET status = ? WHERE id = ?').run(status, bookingId);
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId) as any;

    if (status === 'completed') {
      awardXP(booking.teacher_id, 100);
      awardXP(booking.student_id, 50);
      db.prepare('UPDATE users SET completed_swaps = completed_swaps + 1 WHERE id = ?').run(booking.teacher_id);
      db.prepare('UPDATE users SET completed_swaps = completed_swaps + 1 WHERE id = ?').run(booking.student_id);
    }

    res.json(booking);
  });

  // Swaps
  app.get('/api/swaps', (req, res) => {
    try {
      const swaps = db.prepare(`
        SELECT s.*, u1.name as proposer_name, u1.avatar as proposer_avatar, u2.name as receiver_name, u2.avatar as receiver_avatar
        FROM swaps s
        JOIN users u1 ON s.proposer_id = u1.id
        JOIN users u2 ON s.receiver_id = u2.id
        ORDER BY s.created_at DESC
      `).all();
      res.json(swaps);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/swaps/:userId', (req, res) => {
    const { userId } = req.params;
    const swaps = db.prepare(`
      SELECT s.*, u1.name as proposer_name, u1.avatar as proposer_avatar, u2.name as receiver_name, u2.avatar as receiver_avatar
      FROM swaps s
      JOIN users u1 ON s.proposer_id = u1.id
      JOIN users u2 ON s.receiver_id = u2.id
      WHERE s.proposer_id = ? OR s.receiver_id = ?
      ORDER BY s.created_at DESC
    `).all(userId, userId);
    res.json(swaps);
  });

  app.post('/api/swaps', (req, res) => {
    const { proposer_id, receiver_id, proposer_skill, receiver_skill } = req.body;
    const id = `swap_${Date.now()}`;
    db.prepare(`
      INSERT INTO swaps (id, proposer_id, receiver_id, proposer_skill, receiver_skill, status)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, proposer_id, receiver_id, proposer_skill, receiver_skill, 'pending');

    // Send notification to receiver
    sendNotification(receiver_id, {
      type: 'swap',
      title: 'New Skill Swap Request',
      message: `Someone wants to swap skills with you!`,
      link: '/dashboard'
    });

    res.json({ id, status: 'pending' });
  });

  app.patch('/api/swaps/:id', (req, res) => {
    const { status } = req.body;
    const swapId = req.params.id;
    
    db.prepare('UPDATE swaps SET status = ? WHERE id = ?').run(status, swapId);
    const swap = db.prepare('SELECT * FROM swaps WHERE id = ?').get(swapId);

    // Send notification to proposer
    sendNotification(swap.proposer_id, {
      type: 'swap',
      title: 'Skill Swap Update',
      message: `Your skill swap request has been ${status}.`,
      link: '/dashboard'
    });

    res.json(swap);
  });

  // Stripe Payment Intent
  app.post('/api/create-payment-intent', async (req, res) => {
    const { amount, bookingId } = req.body;
    try {
      const paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(amount * 100),
        currency: 'usd',
        metadata: { bookingId },
      });
      res.json({ clientSecret: paymentIntent.client_secret });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Messages
  app.get('/api/messages/:userId/:otherId', (req, res) => {
    const { userId, otherId } = req.params;
    const messages = db.prepare(`
      SELECT * FROM messages 
      WHERE (sender_id = ? AND receiver_id = ?) 
      OR (sender_id = ? AND receiver_id = ?)
      ORDER BY created_at ASC
    `).all(userId, otherId, otherId, userId);
    res.json(messages);
  });

  // Reviews
  // AI Skill Matching Endpoint
app.get('/api/match', (req, res) => {
  const userId = req.query.userId as string;
  if (!userId) return res.status(400).json({ error: 'User ID required' });

  try {
    const currentUser = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as any;
    if (!currentUser) return res.status(404).json({ error: 'User not found' });

    const currentUserOffered = JSON.parse(currentUser.skills_offered || '[]');
    const currentUserWanted = JSON.parse(currentUser.skills_wanted || '[]');

    // Find users who offer what current user wants AND want what current user offers
    const allUsers = db.prepare('SELECT * FROM users WHERE id != ?').all(userId) as any[];
    
    const matches = allUsers.map(otherUser => {
      const otherUserOffered = JSON.parse(otherUser.skills_offered || '[]');
      const otherUserWanted = JSON.parse(otherUser.skills_wanted || '[]');

      // Intersection of what I want and they offer
      const iWantTheyHave = currentUserWanted.filter((skill: string) => otherUserOffered.includes(skill));
      
      // Intersection of what they want and I have
      const theyWantIHave = otherUserWanted.filter((skill: string) => currentUserOffered.includes(skill));

      let score = 0;
      let matchType = '';

      if (iWantTheyHave.length > 0 && theyWantIHave.length > 0) {
        score = 100;
        matchType = 'Perfect Match';
      } else if (iWantTheyHave.length > 0) {
        score = 50;
        matchType = 'Potential Mentor';
      } else if (theyWantIHave.length > 0) {
        score = 30;
        matchType = 'Potential Student';
      }

      return {
        user: {
          id: otherUser.id,
          name: otherUser.name,
          avatar: otherUser.avatar,
          rating: otherUser.rating,
          level: otherUser.level
        },
        mySkill: theyWantIHave[0] || currentUserOffered[0],
        theirSkill: iWantTheyHave[0] || otherUserOffered[0],
        score,
        matchType
      };
    })
    .filter(match => match.score > 0)
    .sort((a, b) => b.score - a.score);

    res.json(matches);
  } catch (error) {
    console.error('Matching error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

  app.get('/api/reviews/:userId', (req, res) => {
    const { userId } = req.params;
    const reviews = db.prepare(`
      SELECT r.*, u.name as student_name, u.avatar as student_avatar 
      FROM reviews r
      JOIN users u ON r.student_id = u.id
      WHERE r.teacher_id = ?
      ORDER BY r.created_at DESC
    `).all(userId);
    res.json(reviews);
  });

  app.post('/api/reviews', (req, res) => {
    const { teacher_id, student_id, rating, comment } = req.body;
    const id = `rev_${Date.now()}`;
    
    try {
      db.prepare(`
        INSERT INTO reviews (id, teacher_id, student_id, rating, comment)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, teacher_id, student_id, rating, comment);

      const stats = db.prepare(`
        SELECT AVG(rating) as avg_rating, COUNT(*) as count 
        FROM reviews 
        WHERE teacher_id = ?
      `).get(teacher_id) as any;

      db.prepare('UPDATE users SET rating = ?, reviews_count = ? WHERE id = ?')
        .run(stats.avg_rating || 5.0, stats.count || 0, teacher_id);

      res.json({ id, status: 'success' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // --- Socket.io ---
  const sendNotification = (userId: string, notification: any) => {
    const id = `notif_${Date.now()}`;
    const fullNotification = {
      id,
      user_id: userId,
      is_read: false,
      created_at: new Date().toISOString(),
      ...notification
    };
    io.to(userId).emit('notification', fullNotification);
  };

  io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('join', (userId) => {
      socket.join(userId);
      console.log(`User ${userId} joined room`);
    });

    socket.on('send_message', (data) => {
      const { sender_id, receiver_id, content, type } = data;
      const id = `msg_${Date.now()}`;
      db.prepare(`
        INSERT INTO messages (id, sender_id, receiver_id, content, type)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, sender_id, receiver_id, content, type || 'text');

      io.to(receiver_id).emit('receive_message', { id, ...data, created_at: new Date().toISOString() });
      
      // Send general notification
      sendNotification(receiver_id, {
        type: 'message',
        title: 'New Message',
        message: content.length > 50 ? content.substring(0, 50) + '...' : content,
        link: '/dashboard'
      });

      socket.emit('message_sent', { id, ...data, created_at: new Date().toISOString() });
    });

    socket.on('disconnect', () => {
      console.log('User disconnected');
    });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static('dist'));
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
