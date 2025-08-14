const express = require("express")
const { body, validationResult } = require("express-validator")
const auth = require("../middleware/auth")
const Application = require("../models/Application")
const Device = require("../models/Device")
const SensorData = require("../models/SensorData")
const mqttService = require("../services/mqttService")

const router = express.Router()

// Get user dashboard (applications with devices)
router.get("/", auth, async (req, res) => {
  try {
    const applications = await Application.find({ userId: req.user.userId, isActive: true })
      .populate({
        path: "devices",
        match: { isActive: true },
        select: "name deviceId deviceType unit lastSeen isActive",
      })
      .sort({ createdAt: -1 })

    // Get device count for each application
    const applicationsWithDevices = await Promise.all(
      applications.map(async (app) => {
        const devices = await Device.find({ applicationId: app._id, isActive: true })
        return {
          ...app.toObject(),
          devices,
          deviceCount: devices.length,
        }
      }),
    )

    res.status(200).json({
      success: true,
      data: {
        applications: applicationsWithDevices,
        totalApplications: applications.length,
      },
    })
  } catch (error) {
    console.error("Dashboard error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Create new application
router.post(
  "/applications",
  [
    auth,
    body("name")
      .trim()
      .isLength({ min: 2, max: 100 })
      .withMessage("Application name must be between 2 and 100 characters"),
    body("description")
      .optional()
      .trim()
      .isLength({ max: 500 })
      .withMessage("Description cannot exceed 500 characters"),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req)
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: "Validation failed",
          errors: errors.array(),
        })
      }

      const { name, description } = req.body

      // Check if application name already exists for this user
      const existingApp = await Application.findOne({
        userId: req.user.userId,
        name: name.trim(),
        isActive: true,
      })

      if (existingApp) {
        return res.status(409).json({
          success: false,
          message: "Application with this name already exists",
        })
      }

      const application = new Application({
        name: name.trim(),
        description: description?.trim(),
        userId: req.user.userId,
      })

      await application.save()

      res.status(201).json({
        success: true,
        message: "Application created successfully",
        data: { application },
      })
    } catch (error) {
      console.error("Create application error:", error)
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: process.env.NODE_ENV === "development" ? error.message : {},
      })
    }
  },
)

// Get specific application with devices
router.get("/applications/:id", auth, async (req, res) => {
  try {
    const application = await Application.findOne({
      _id: req.params.id,
      userId: req.user.userId,
      isActive: true,
    })

    if (!application) {
      return res.status(404).json({
        success: false,
        message: "Application not found",
      })
    }

    const devices = await Device.find({
      applicationId: application._id,
      isActive: true,
    }).sort({ createdAt: -1 })

    res.status(200).json({
      success: true,
      data: {
        application: {
          ...application.toObject(),
          devices,
          deviceCount: devices.length,
        },
      },
    })
  } catch (error) {
    console.error("Get application error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Create new device
router.post(
  "/applications/:id/devices",
  [
    auth,
    body("name").trim().isLength({ min: 2, max: 100 }).withMessage("Device name must be between 2 and 100 characters"),
    body("deviceId")
      .trim()
      .isLength({ min: 1, max: 50 })
      .withMessage("Device ID is required and cannot exceed 50 characters"),
    body("deviceType")
      .isIn(["temperature", "humidity", "pressure", "light", "motion", "gas", "other"])
      .withMessage("Invalid device type"),
    body("mqttTopic")
      .trim()
      .isLength({ min: 1, max: 200 })
      .withMessage("MQTT topic is required and cannot exceed 200 characters"),
    body("unit").optional().trim().isLength({ max: 20 }).withMessage("Unit cannot exceed 20 characters"),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req)
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: "Validation failed",
          errors: errors.array(),
        })
      }

      // Verify application belongs to user
      const application = await Application.findOne({
        _id: req.params.id,
        userId: req.user.userId,
        isActive: true,
      })

      if (!application) {
        return res.status(404).json({
          success: false,
          message: "Application not found",
        })
      }

      const { name, deviceId, deviceType, mqttTopic, unit } = req.body

      // Check if device ID already exists
      const existingDevice = await Device.findOne({
        deviceId: deviceId.trim().toUpperCase(),
      })

      if (existingDevice) {
        return res.status(409).json({
          success: false,
          message: "Device with this ID already exists",
        })
      }

      const device = new Device({
        name: name.trim(),
        deviceId: deviceId.trim().toUpperCase(),
        deviceType,
        applicationId: application._id,
        mqttTopic: mqttTopic.trim(),
        unit: unit?.trim(),
      })

      await device.save()

      // Subscribe to the new device's MQTT topic
      mqttService.subscribeToTopic(device.mqttTopic)

      res.status(201).json({
        success: true,
        message: "Device created successfully",
        data: { device },
      })
    } catch (error) {
      console.error("Create device error:", error)
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: process.env.NODE_ENV === "development" ? error.message : {},
      })
    }
  },
)

// Get device details with recent sensor data
router.get("/devices/:id", auth, async (req, res) => {
  try {
    const device = await Device.findById(req.params.id).populate({
      path: "applicationId",
      select: "name userId",
    })

    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      })
    }

    // Verify device belongs to user's application
    if (device.applicationId.userId.toString() !== req.user.userId) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      })
    }

    // Get recent sensor data (last 24 hours)
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const recentData = await SensorData.find({
      deviceId: device._id,
      timestamp: { $gte: twentyFourHoursAgo },
    })
      .sort({ timestamp: -1 })
      .limit(100)

    res.status(200).json({
      success: true,
      data: {
        device,
        recentData,
        dataCount: recentData.length,
      },
    })
  } catch (error) {
    console.error("Get device error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Delete application
router.delete("/applications/:id", auth, async (req, res) => {
  try {
    const application = await Application.findOne({
      _id: req.params.id,
      userId: req.user.userId,
      isActive: true,
    })

    if (!application) {
      return res.status(404).json({
        success: false,
        message: "Application not found",
      })
    }

    // Soft delete application and its devices
    application.isActive = false
    await application.save()

    await Device.updateMany({ applicationId: application._id }, { isActive: false })

    res.status(200).json({
      success: true,
      message: "Application deleted successfully",
    })
  } catch (error) {
    console.error("Delete application error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Delete device
router.delete("/devices/:id", auth, async (req, res) => {
  try {
    const device = await Device.findById(req.params.id).populate({
      path: "applicationId",
      select: "userId",
    })

    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      })
    }

    // Verify device belongs to user's application
    if (device.applicationId.userId.toString() !== req.user.userId) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      })
    }

    // Soft delete device
    device.isActive = false
    await device.save()

    res.status(200).json({
      success: true,
      message: "Device deleted successfully",
    })
  } catch (error) {
    console.error("Delete device error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Get historical sensor data for visualization
router.get("/devices/:id/data", auth, async (req, res) => {
  try {
    const device = await Device.findById(req.params.id).populate({
      path: "applicationId",
      select: "userId",
    })

    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      })
    }

    // Verify device belongs to user's application
    if (device.applicationId.userId.toString() !== req.user.userId) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      })
    }

    // Parse query parameters
    const { timeRange = "24h", limit = 1000, aggregation = "none", startDate, endDate } = req.query

    // Calculate time range
    let dateFilter = {}
    const now = new Date()

    if (startDate && endDate) {
      dateFilter = {
        timestamp: {
          $gte: new Date(startDate),
          $lte: new Date(endDate),
        },
      }
    } else {
      const timeRanges = {
        "1h": 1 * 60 * 60 * 1000,
        "6h": 6 * 60 * 60 * 1000,
        "24h": 24 * 60 * 60 * 1000,
        "7d": 7 * 24 * 60 * 60 * 1000,
        "30d": 30 * 24 * 60 * 60 * 1000,
      }

      const timeMs = timeRanges[timeRange] || timeRanges["24h"]
      dateFilter = {
        timestamp: { $gte: new Date(now.getTime() - timeMs) },
      }
    }

    let sensorData

    if (aggregation === "none") {
      // Get raw data
      sensorData = await SensorData.find({
        deviceId: device._id,
        ...dateFilter,
      })
        .sort({ timestamp: -1 })
        .limit(Number.parseInt(limit))
    } else {
      // Get aggregated data
      const groupBy = {
        hourly: {
          year: { $year: "$timestamp" },
          month: { $month: "$timestamp" },
          day: { $dayOfMonth: "$timestamp" },
          hour: { $hour: "$timestamp" },
        },
        daily: {
          year: { $year: "$timestamp" },
          month: { $month: "$timestamp" },
          day: { $dayOfMonth: "$timestamp" },
        },
        weekly: {
          year: { $year: "$timestamp" },
          week: { $week: "$timestamp" },
        },
      }

      sensorData = await SensorData.aggregate([
        {
          $match: {
            deviceId: device._id,
            ...dateFilter,
          },
        },
        {
          $group: {
            _id: groupBy[aggregation] || groupBy.hourly,
            avgValue: { $avg: "$value" },
            minValue: { $min: "$value" },
            maxValue: { $max: "$value" },
            count: { $sum: 1 },
            timestamp: { $first: "$timestamp" },
          },
        },
        { $sort: { timestamp: -1 } },
        { $limit: Number.parseInt(limit) },
      ])
    }

    res.status(200).json({
      success: true,
      data: {
        device: {
          id: device._id,
          name: device.name,
          type: device.deviceType,
          unit: device.unit,
        },
        sensorData,
        metadata: {
          timeRange,
          aggregation,
          totalRecords: sensorData.length,
          dateFilter,
        },
      },
    })
  } catch (error) {
    console.error("Get sensor data error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Get device statistics
router.get("/devices/:id/stats", auth, async (req, res) => {
  try {
    const device = await Device.findById(req.params.id).populate({
      path: "applicationId",
      select: "userId",
    })

    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      })
    }

    // Verify device belongs to user's application
    if (device.applicationId.userId.toString() !== req.user.userId) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      })
    }

    const { timeRange = "24h" } = req.query

    // Calculate time range
    const now = new Date()
    const timeRanges = {
      "1h": 1 * 60 * 60 * 1000,
      "6h": 6 * 60 * 60 * 1000,
      "24h": 24 * 60 * 60 * 1000,
      "7d": 7 * 24 * 60 * 60 * 1000,
      "30d": 30 * 24 * 60 * 60 * 1000,
    }

    const timeMs = timeRanges[timeRange] || timeRanges["24h"]
    const startTime = new Date(now.getTime() - timeMs)

    // Get statistics using aggregation
    const stats = await SensorData.aggregate([
      {
        $match: {
          deviceId: device._id,
          timestamp: { $gte: startTime },
        },
      },
      {
        $group: {
          _id: null,
          avgValue: { $avg: "$value" },
          minValue: { $min: "$value" },
          maxValue: { $max: "$value" },
          totalReadings: { $sum: 1 },
          firstReading: { $min: "$timestamp" },
          lastReading: { $max: "$timestamp" },
        },
      },
    ])

    // Get latest reading
    const latestReading = await SensorData.findOne({
      deviceId: device._id,
    }).sort({ timestamp: -1 })

    const deviceStats = stats[0] || {
      avgValue: 0,
      minValue: 0,
      maxValue: 0,
      totalReadings: 0,
      firstReading: null,
      lastReading: null,
    }

    res.status(200).json({
      success: true,
      data: {
        device: {
          id: device._id,
          name: device.name,
          type: device.deviceType,
          unit: device.unit,
          lastSeen: device.lastSeen,
        },
        statistics: {
          ...deviceStats,
          latestValue: latestReading?.value || null,
          latestTimestamp: latestReading?.timestamp || null,
          timeRange,
        },
      },
    })
  } catch (error) {
    console.error("Get device stats error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Get multiple devices data for comparison
router.post("/devices/compare", auth, async (req, res) => {
  try {
    const { deviceIds, timeRange = "24h", aggregation = "hourly" } = req.body

    if (!deviceIds || !Array.isArray(deviceIds) || deviceIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Device IDs array is required",
      })
    }

    // Verify all devices belong to user's applications
    const devices = await Device.find({
      _id: { $in: deviceIds },
      isActive: true,
    }).populate({
      path: "applicationId",
      select: "userId",
    })

    const unauthorizedDevices = devices.filter((device) => device.applicationId.userId.toString() !== req.user.userId)

    if (unauthorizedDevices.length > 0) {
      return res.status(403).json({
        success: false,
        message: "Access denied to some devices",
      })
    }

    // Calculate time range
    const now = new Date()
    const timeRanges = {
      "1h": 1 * 60 * 60 * 1000,
      "6h": 6 * 60 * 60 * 1000,
      "24h": 24 * 60 * 60 * 1000,
      "7d": 7 * 24 * 60 * 60 * 1000,
      "30d": 30 * 24 * 60 * 60 * 1000,
    }

    const timeMs = timeRanges[timeRange] || timeRanges["24h"]
    const startTime = new Date(now.getTime() - timeMs)

    // Get aggregated data for all devices
    const groupBy = {
      hourly: {
        year: { $year: "$timestamp" },
        month: { $month: "$timestamp" },
        day: { $dayOfMonth: "$timestamp" },
        hour: { $hour: "$timestamp" },
      },
      daily: {
        year: { $year: "$timestamp" },
        month: { $month: "$timestamp" },
        day: { $dayOfMonth: "$timestamp" },
      },
    }

    const comparisonData = await Promise.all(
      devices.map(async (device) => {
        const data = await SensorData.aggregate([
          {
            $match: {
              deviceId: device._id,
              timestamp: { $gte: startTime },
            },
          },
          {
            $group: {
              _id: groupBy[aggregation] || groupBy.hourly,
              avgValue: { $avg: "$value" },
              timestamp: { $first: "$timestamp" },
            },
          },
          { $sort: { timestamp: 1 } },
        ])

        return {
          device: {
            id: device._id,
            name: device.name,
            type: device.deviceType,
            unit: device.unit,
          },
          data,
        }
      }),
    )

    res.status(200).json({
      success: true,
      data: {
        comparison: comparisonData,
        metadata: {
          timeRange,
          aggregation,
          deviceCount: devices.length,
        },
      },
    })
  } catch (error) {
    console.error("Compare devices error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

// Export device data as CSV
router.get("/devices/:id/export", auth, async (req, res) => {
  try {
    const device = await Device.findById(req.params.id).populate({
      path: "applicationId",
      select: "userId",
    })

    if (!device) {
      return res.status(404).json({
        success: false,
        message: "Device not found",
      })
    }

    // Verify device belongs to user's application
    if (device.applicationId.userId.toString() !== req.user.userId) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      })
    }

    const { timeRange = "24h", format = "csv" } = req.query

    // Calculate time range
    const now = new Date()
    const timeRanges = {
      "1h": 1 * 60 * 60 * 1000,
      "6h": 6 * 60 * 60 * 1000,
      "24h": 24 * 60 * 60 * 1000,
      "7d": 7 * 24 * 60 * 60 * 1000,
      "30d": 30 * 24 * 60 * 60 * 1000,
    }

    const timeMs = timeRanges[timeRange] || timeRanges["24h"]
    const startTime = new Date(now.getTime() - timeMs)

    const sensorData = await SensorData.find({
      deviceId: device._id,
      timestamp: { $gte: startTime },
    }).sort({ timestamp: 1 })

    if (format === "csv") {
      // Generate CSV
      const csvHeader = "Timestamp,Value,Quality\n"
      const csvData = sensorData
        .map((data) => `${data.timestamp.toISOString()},${data.value},${data.quality}`)
        .join("\n")

      const csv = csvHeader + csvData

      res.setHeader("Content-Type", "text/csv")
      res.setHeader("Content-Disposition", `attachment; filename="${device.name}_${timeRange}.csv"`)
      res.send(csv)
    } else {
      // Return JSON
      res.status(200).json({
        success: true,
        data: {
          device: {
            id: device._id,
            name: device.name,
            type: device.deviceType,
            unit: device.unit,
          },
          sensorData,
          metadata: {
            timeRange,
            totalRecords: sensorData.length,
            exportedAt: new Date(),
          },
        },
      })
    }
  } catch (error) {
    console.error("Export device data error:", error)
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === "development" ? error.message : {},
    })
  }
})

module.exports = router
