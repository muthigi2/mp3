var User = require('../models/user');
var Task = require('../models/task');

function parseJSONParam(raw) {
    if (raw === undefined) return undefined;
    try { return JSON.parse(raw); } catch (e) { return undefined; }
}

function buildQuery(model, req) {
    var where = parseJSONParam(req.query.where);
    var sort = parseJSONParam(req.query.sort);
    var select = parseJSONParam(req.query.select || req.query.filter); // support alias used by scripts
    var skip = req.query.skip ? parseInt(req.query.skip, 10) : undefined;
    var limit = req.query.limit ? parseInt(req.query.limit, 10) : undefined;
    var count = (req.query.count === 'true' || req.query.count === true);

    var query = model.find(where || {});
    if (sort) query = query.sort(sort);
    if (select) query = query.select(select);
    if (skip !== undefined) query = query.skip(skip);
    if (limit !== undefined) query = query.limit(limit);

    return { query: query, count: count };
}

module.exports = function (router) {
    var usersRoute = router.route('/users');
    var userIdRoute = router.route('/users/:id');

    // GET /users
    usersRoute.get(async function (req, res) {
        try {
            var built = buildQuery(User, req);
            if (built.count) {
                var count = await User.countDocuments(parseJSONParam(req.query.where) || {});
                return res.status(200).json({ message: 'OK', data: count });
            }
            var users = await built.query.exec();
            return res.status(200).json({ message: 'OK', data: users });
        } catch (err) {
            return res.status(400).json({ message: 'Invalid query parameters', data: { error: 'invalid_query' } });
        }
    });

    // POST /users
    usersRoute.post(async function (req, res) {
        try {
            if (!req.body || !req.body.name || !req.body.email) {
                return res.status(400).json({ message: 'Name and email are required', data: { error: 'validation' } });
            }
            var user = new User({
                name: req.body.name,
                email: req.body.email,
                pendingTasks: Array.isArray(req.body.pendingTasks) ? req.body.pendingTasks : []
            });
            await user.save();
            return res.status(201).json({ message: 'User created', data: user });
        } catch (err) {
            var code = err.code === 11000 ? 400 : 500; // duplicate email
            var msg = err.code === 11000 ? 'Email must be unique' : 'Server error creating user';
            var data = err.code === 11000 ? { error: 'duplicate', field: 'email' } : { error: 'server_error' };
            return res.status(code).json({ message: msg, data: data });
        }
    });

    // GET /users/:id
    userIdRoute.get(async function (req, res) {
        try {
            var select = parseJSONParam(req.query.select || req.query.filter);
            var userQ = User.findById(req.params.id);
            if (select) userQ = userQ.select(select);
            var user = await userQ.exec();
            if (!user) return res.status(404).json({ message: 'User not found', data: { error: 'not_found' } });
            return res.status(200).json({ message: 'OK', data: user });
        } catch (err) {
            // Treat invalid ObjectId as not found per FAQ
            return res.status(404).json({ message: 'User not found', data: { error: 'not_found' } });
        }
    });

    // PUT /users/:id (replace entire user)
    userIdRoute.put(async function (req, res) {
        try {
            if (!req.body || !req.body.name || !req.body.email) {
                return res.status(400).json({ message: 'Name and email are required', data: { error: 'validation' } });
            }
            var replacement = {
                name: req.body.name,
                email: req.body.email,
                pendingTasks: Array.isArray(req.body.pendingTasks) ? Array.from(new Set(req.body.pendingTasks.map(String))) : []
            };
            var user = await User.findByIdAndUpdate(req.params.id, replacement, { new: true, runValidators: true, overwrite: true });
            if (!user) return res.status(404).json({ message: 'User not found', data: { error: 'not_found' } });

            // Two-way reference: ensure each pending task references this user appropriately
            if (Array.isArray(user.pendingTasks)) {
                // Unassign tasks that are no longer pending for this user
                await Task.updateMany({ assignedUser: req.params.id, _id: { $nin: user.pendingTasks } }, { $set: { assignedUser: '', assignedUserName: 'unassigned' } });

                // For tasks to be assigned to this user, remove from previous owners' pendingTasks
                var tasksToAssign = await Task.find({ _id: { $in: user.pendingTasks } }, { assignedUser: 1 });
                for (var i = 0; i < tasksToAssign.length; i++) {
                    var t = tasksToAssign[i];
                    if (t.assignedUser && t.assignedUser.toString() !== user._id.toString()) {
                        // Remove task from previous owner's pendingTasks
                        await User.updateOne({ _id: t.assignedUser.toString() }, { $pull: { pendingTasks: t._id.toString() } });
                        // Force de-duplication on previous owner's pendingTasks in case of duplicates
                        var prevOwner = await User.findById(t.assignedUser.toString());
                        if (prevOwner && Array.isArray(prevOwner.pendingTasks)) {
                            prevOwner.pendingTasks = Array.from(new Set(prevOwner.pendingTasks.map(String)));
                            await prevOwner.save();
                        }
                    }
                }

                // Assign tasks listed in pendingTasks to this user
                await Task.updateMany({ _id: { $in: user.pendingTasks } }, { $set: { assignedUser: user._id.toString(), assignedUserName: user.name } });
            }

            return res.status(200).json({ message: 'User updated', data: user });
        } catch (err) {
            if (err && (err.name === 'CastError' || err.kind === 'ObjectId')) {
                return res.status(404).json({ message: 'User not found', data: { error: 'not_found' } });
            }
            var code = err.code === 11000 ? 400 : 500;
            var msg = err.code === 11000 ? 'Email must be unique' : 'Server error updating user';
            var data = err.code === 11000 ? { error: 'duplicate', field: 'email' } : { error: 'server_error' };
            return res.status(code).json({ message: msg, data: data });
        }
    });

    // DELETE /users/:id
    userIdRoute.delete(async function (req, res) {
        try {
            var user = await User.findByIdAndDelete(req.params.id);
            if (!user) return res.status(404).json({ message: 'User not found', data: { error: 'not_found' } });

            // Two-way reference: unassign the user's pending tasks
            await Task.updateMany({ _id: { $in: user.pendingTasks } }, { $set: { assignedUser: '', assignedUserName: 'unassigned' } });

            return res.status(204).end();
        } catch (err) {
            if (err && (err.name === 'CastError' || err.kind === 'ObjectId')) {
                return res.status(404).json({ message: 'User not found', data: { error: 'not_found' } });
            }
            return res.status(500).json({ message: 'Server error deleting user', data: { error: 'server_error' } });
        }
    });

    return router;
};


