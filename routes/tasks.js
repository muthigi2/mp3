var Task = require('../models/task');
var User = require('../models/user');

function parseJSONParam(raw) {
    if (raw === undefined) return undefined;
    try { return JSON.parse(raw); } catch (e) { return undefined; }
}

function parseBoolean(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        var lower = value.toLowerCase();
        if (lower === 'true') return true;
        if (lower === 'false') return false;
    }
    return Boolean(value);
}

function buildQuery(model, req) {
    var where = parseJSONParam(req.query.where);
    var sort = parseJSONParam(req.query.sort);
    var select = parseJSONParam(req.query.select || req.query.filter); // support alias
    var skip = req.query.skip ? parseInt(req.query.skip, 10) : undefined;
    var limit = req.query.limit ? parseInt(req.query.limit, 10) : 100; // default 100 for tasks
    var count = (req.query.count === 'true' || req.query.count === true);

    var query = model.find(where || {});
    if (sort) query = query.sort(sort);
    if (select) query = query.select(select);
    if (skip !== undefined) query = query.skip(skip);
    if (limit !== undefined) query = query.limit(limit);

    return { query: query, count: count };
}

module.exports = function (router) {
    var tasksRoute = router.route('/tasks');
    var taskIdRoute = router.route('/tasks/:id');

    // GET /tasks
    tasksRoute.get(async function (req, res) {
        try {
            var built = buildQuery(Task, req);
            if (built.count) {
                var count = await Task.countDocuments(parseJSONParam(req.query.where) || {});
                return res.status(200).json({ message: 'OK', data: count });
            }
            var tasks = await built.query.exec();
            return res.status(200).json({ message: 'OK', data: tasks });
        } catch (err) {
            return res.status(400).json({ message: 'Invalid query parameters', data: { error: 'invalid_query' } });
        }
    });

    // POST /tasks
    tasksRoute.post(async function (req, res) {
        try {
            if (!req.body || !req.body.name || !req.body.deadline) {
                return res.status(400).json({ message: 'Name and deadline are required', data: { error: 'validation' } });
            }
            var task = new Task({
                name: req.body.name,
                description: req.body.description || '',
                deadline: req.body.deadline,
                completed: parseBoolean(req.body.completed),
                assignedUser: req.body.assignedUser || '',
                assignedUserName: req.body.assignedUserName || (req.body.assignedUser ? '' : 'unassigned')
            });
            await task.save();

            // Two-way reference: if assigned and not completed, add to user's pendingTasks
            if (task.assignedUser && !task.completed) {
                var user = await User.findById(task.assignedUser);
                if (user) {
                    if (!user.pendingTasks.includes(task._id.toString())) {
                        user.pendingTasks.push(task._id.toString());
                        await user.save();
                    }
                    // Ensuring that assignedUserName is in sync
                    if (task.assignedUserName !== user.name) {
                        task.assignedUserName = user.name;
                        await task.save();
                    }
                } else {
                    // If user not found, unassign
                    task.assignedUser = '';
                    task.assignedUserName = 'unassigned';
                    await task.save();
                }
            }

            return res.status(201).json({ message: 'Task created', data: task });
        } catch (err) {
            return res.status(500).json({ message: 'Server error creating task', data: { error: 'server_error' } });
        }
    });

    // GET /tasks/:id
    taskIdRoute.get(async function (req, res) {
        try {
            var select = parseJSONParam(req.query.select || req.query.filter);
            var taskQ = Task.findById(req.params.id);
            if (select) taskQ = taskQ.select(select);
            var task = await taskQ.exec();
            if (!task) return res.status(404).json({ message: 'Task not found', data: { error: 'not_found' } });
            return res.status(200).json({ message: 'OK', data: task });
        } catch (err) {
            // Treat invalid ObjectId as not found
            return res.status(404).json({ message: 'Task not found', data: { error: 'not_found' } });
        }
    });

    // PUT /tasks/:id
    taskIdRoute.put(async function (req, res) {
        try {
            if (!req.body || !req.body.name || !req.body.deadline) {
                return res.status(400).json({ message: 'Name and deadline are required', data: { error: 'validation' } });
            }

            // Fetch existing for two-way adjustments later
            var existing = await Task.findById(req.params.id);
            if (!existing) return res.status(404).json({ message: 'Task not found', data: { error: 'not_found' } });

            var replacement = {
                name: req.body.name,
                description: req.body.description || '',
                deadline: req.body.deadline,
                completed: parseBoolean(req.body.completed),
                assignedUser: req.body.assignedUser || '',
                assignedUserName: req.body.assignedUserName || (req.body.assignedUser ? '' : 'unassigned')
            };

            var task = await Task.findByIdAndUpdate(req.params.id, replacement, { new: true, runValidators: true, overwrite: true });

            // Two-way reference
            var prevUserId = existing.assignedUser;
            var newUserId = task.assignedUser;

            // If assignment changed or completion changed, updating users' pendingTasks accordingly
            if (prevUserId && prevUserId !== newUserId) {
                await User.updateOne({ _id: prevUserId }, { $pull: { pendingTasks: task._id.toString() } });
            }
            if (newUserId && !task.completed) {
                var newUser = await User.findById(newUserId);
                if (newUser) {
                    if (!newUser.pendingTasks.includes(task._id.toString())) {
                        newUser.pendingTasks.push(task._id.toString());
                        await newUser.save();
                    }
                    if (task.assignedUserName !== newUser.name) {
                        task.assignedUserName = newUser.name;
                        await task.save();
                    }
                } else {
                    task.assignedUser = '';
                    task.assignedUserName = 'unassigned';
                    await task.save();
                }
            }
            // If now completed, remove from pendingTasks
            if (newUserId && task.completed) {
                await User.updateOne({ _id: newUserId }, { $pull: { pendingTasks: task._id.toString() } });
            }

            return res.status(200).json({ message: 'Task updated', data: task });
        } catch (err) {
            if (err && (err.name === 'CastError' || err.kind === 'ObjectId')) {
                return res.status(404).json({ message: 'Task not found', data: { error: 'not_found' } });
            }
            return res.status(500).json({ message: 'Server error updating task', data: { error: 'server_error' } });
        }
    });

    // DELETE /tasks/:id
    taskIdRoute.delete(async function (req, res) {
        try {
            var task = await Task.findByIdAndDelete(req.params.id);
            if (!task) return res.status(404).json({ message: 'Task not found', data: { error: 'not_found' } });

            // Two-way reference: removing from assigned user's pendingTasks
            if (task.assignedUser) {
                await User.updateOne({ _id: task.assignedUser }, { $pull: { pendingTasks: task._id.toString() } });
            }

            return res.status(204).end();
        } catch (err) {
            if (err && (err.name === 'CastError' || err.kind === 'ObjectId')) {
                return res.status(404).json({ message: 'Task not found', data: { error: 'not_found' } });
            }
            return res.status(500).json({ message: 'Server error deleting task', data: { error: 'server_error' } });
        }
    });

    return router;
};


