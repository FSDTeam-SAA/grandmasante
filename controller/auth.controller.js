import AppError from "../errors/AppError.js";
import crypto from "crypto";
import { createToken, verifyToken } from "../utils/authToken.js";
import catchAsync from "../utils/catchAsync.js";
import { generateOTP } from "../utils/commonMethod.js";
import httpStatus from "http-status";
import sendResponse from "../utils/sendResponse.js";
import { sendEmail } from "../utils/sendEmail.js";
import { User } from "./../model/user.model.js";
import { normalizeCountry } from "../utils/pricing.js";
import { verifyFirebaseIdToken } from "../utils/firebaseToken.js";

const issueAppTokens = async (user) => {
  const jwtPayload = {
    _id: user._id,
    email: user.email,
    role: user.role,
  };

  const accessToken = createToken(
    jwtPayload,
    process.env.JWT_ACCESS_SECRET,
    process.env.JWT_ACCESS_EXPIRES_IN,
  );
  const refreshToken = createToken(
    jwtPayload,
    process.env.JWT_REFRESH_SECRET,
    process.env.JWT_REFRESH_EXPIRES_IN,
  );

  user.refreshToken = refreshToken;
  await user.save();

  return {
    accessToken,
    refreshToken,
    role: user.role,
    _id: user._id,
    user,
  };
};

const generateSystemPassword = () =>
  `G-${crypto.randomBytes(24).toString("base64url")}!9aA`;

// The registration token is returned to the client, so it must never hold the raw OTP.
const hashRegistrationOtp = (otp, email) =>
  crypto
    .createHmac("sha256", process.env.OTP_SECRET || process.env.JWT_ACCESS_SECRET || "otp")
    .update(`${String(otp).trim()}:${(email || "").toLowerCase().trim()}`)
    .digest("hex");

const buildRegistrationVerificationPayload = ({
  name,
  email,
  password,
  role,
  phone,
  address,
  country,
}) => ({
  purpose: "registration",
  name: name?.trim() || "",
  email: email?.toLowerCase().trim(),
  password,
  role,
  phone: phone?.trim() || "",
  address: address?.trim() || "",
  country: normalizeCountry(country),
});

export const register = catchAsync(async (req, res) => {
  const {
    name,
    email,
    password,
    role = "user",
    phone,
    address,
    country,
  } = req.body;
  if (!email || !password) {
    throw new AppError(httpStatus.FORBIDDEN, "Please fill in all fields");
  }

  const normalizedEmail = email.toLowerCase().trim();
  const finalRole = role?.trim() || "user";
  const allowedRoles = ["user", "commercial", "in_house"];

  if (!allowedRoles.includes(finalRole)) {
    throw new AppError(httpStatus.BAD_REQUEST, "Invalid role selected");
  }

  const checkUser = await User.findOne({ email: normalizedEmail });
  if (checkUser)
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Email already exists, please try another email",
    );

  const otp = generateOTP();
  const verificationPayload = buildRegistrationVerificationPayload({
    name,
    email: normalizedEmail,
    password,
    role: finalRole,
    phone,
    address,
    country,
  });
  const verificationToken = createToken(
    {
      ...verificationPayload,
      otpHash: hashRegistrationOtp(otp, verificationPayload.email),
    },
    process.env.OTP_SECRET,
    process.env.OTP_EXPIRE,
  );

  await sendEmail(
    normalizedEmail,
    "Verify your Grandma Sante account",
    `Your OTP is ${otp}`,
  );

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "OTP sent to your email successfully",
    data: {
      email: normalizedEmail,
      verificationToken,
      purpose: "registration",
    },
  });
});

export const login = catchAsync(async (req, res) => {
  const { email, password } = req.body;
  const user = await User.isUserExistsByEmail(email);
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }
  if (
    user?.password &&
    !(await User.isPasswordMatched(password, user.password))
  ) {
    throw new AppError(httpStatus.FORBIDDEN, "Password is not correct");
  }
  if (!(await User.isOTPVerified(user._id))) {
    const otp = generateOTP();
    const jwtPayloadOTP = {
      otp: otp,
    };

    const otptoken = createToken(
      jwtPayloadOTP,
      process.env.OTP_SECRET,
      process.env.OTP_EXPIRE,
    );
    user.verificationInfo.token = otptoken;
    await user.save();
    await sendEmail(user.email, "Registerd Account", `Your OTP is ${otp}`);

    return sendResponse(res, {
      statusCode: httpStatus.FORBIDDEN,
      success: false,
      message: "OTP is not verified, please verify your OTP",
      data: { email: user.email },
    });
  }
  const jwtPayload = {
    _id: user._id,
    email: user.email,
    role: user.role,
  };
  const accessToken = createToken(
    jwtPayload,
    process.env.JWT_ACCESS_SECRET,
    process.env.JWT_ACCESS_EXPIRES_IN,
  );

  const refreshToken = createToken(
    jwtPayload,
    process.env.JWT_REFRESH_SECRET,
    process.env.JWT_REFRESH_EXPIRES_IN,
  );

  user.refreshToken = refreshToken;
  let _user = await user.save();

  res.cookie("refreshToken", refreshToken, {
    secure: true,
    httpOnly: true,
    sameSite: "none",
    maxAge: 1000 * 60 * 60 * 24 * 365,
  });

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "User Logged in successfully",
    data: {
      accessToken,
      refreshToken: refreshToken,
      role: user.role,
      _id: user._id,
      user: user,
    },
  });
});

export const googleSignUp = catchAsync(async (req, res) => {
  const {
    idToken,
    name,
    role = "user",
    phone = "",
    address = "",
    country = "",
  } = req.body;

  const decodedToken = await verifyFirebaseIdToken(idToken);
  const email = decodedToken?.email?.toLowerCase().trim();

  if (!email) {
    throw new AppError(httpStatus.BAD_REQUEST, "Google email not found");
  }

  const existingUser = await User.findOne({ email });
  if (existingUser) {
    throw new AppError(
      httpStatus.CONFLICT,
      "Account already exists. Please use Google sign in.",
    );
  }

  const allowedRoles = ["user", "commercial", "in_house"];
  if (!allowedRoles.includes(role)) {
    throw new AppError(httpStatus.BAD_REQUEST, "Invalid role selected");
  }

  const createdUser = await User.create({
    name: name?.trim() || decodedToken?.name || "Google User",
    email,
    password: generateSystemPassword(),
    role,
    phone: phone?.trim() || "",
    address: address?.trim() || "",
    country: normalizeCountry(country),
    avatar: {
      public_id: "",
      url: decodedToken?.picture || "",
    },
    verificationInfo: {
      token: "",
      verified: true,
    },
  });

  const authData = await issueAppTokens(createdUser);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Google sign up successful",
    data: authData,
  });
});

export const googleSignIn = catchAsync(async (req, res) => {
  const { idToken } = req.body;

  const decodedToken = await verifyFirebaseIdToken(idToken);
  const email = decodedToken?.email?.toLowerCase().trim();

  if (!email) {
    throw new AppError(httpStatus.BAD_REQUEST, "Google email not found");
  }

  const existingUser = await User.findOne({ email });
  if (!existingUser) {
    throw new AppError(
      httpStatus.NOT_FOUND,
      "Account not found. Please sign up first.",
    );
  }

  const authData = await issueAppTokens(existingUser);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Google sign in successful",
    data: authData,
  });
});

export const forgetPassword = catchAsync(async (req, res) => {
  const { email } = req.body;

  const user = await User.isUserExistsByEmail(email);
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }

  const otp = generateOTP();
  const otpPayload = { otp };
  const otpToken = createToken(
    otpPayload,
    process.env.OTP_SECRET,
    process.env.OTP_EXPIRE,
  );

  user.password_reset_token = otpToken;
  await user.save();

  await sendEmail(user.email, "Reset Password", `Your OTP is ${otp}`);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "OTP sent to your email successfully",
    data: null,
  });
});

export const resetPassword = catchAsync(async (req, res) => {
  const { email, otp, password } = req.body;

  const user = await User.isUserExistsByEmail(email);
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }

  if (!user.password_reset_token) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Password reset token is invalid or expired",
    );
  }

  let decoded;
  try {
    decoded = verifyToken(user.password_reset_token, process.env.OTP_SECRET);
  } catch (err) {
    throw new AppError(httpStatus.BAD_REQUEST, "OTP expired or invalid");
  }

  if (decoded.otp !== otp) {
    throw new AppError(httpStatus.BAD_REQUEST, "Invalid OTP");
  }

  user.password = password;
  user.password_reset_token = undefined;
  await user.save();

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Password reset successfully",
    data: null,
  });
});

export const verifyEmail = catchAsync(async (req, res) => {
  const { email, otp, verificationToken } = req.body;

  if (!otp) {
    throw new AppError(httpStatus.BAD_REQUEST, "OTP is required");
  }

  if (verificationToken) {
    let decodedRegistrationToken;

    try {
      decodedRegistrationToken = verifyToken(
        verificationToken,
        process.env.OTP_SECRET,
      );
    } catch (err) {
      throw new AppError(httpStatus.BAD_REQUEST, "OTP expired or invalid");
    }

    if (decodedRegistrationToken.purpose !== "registration") {
      throw new AppError(httpStatus.BAD_REQUEST, "Invalid verification token");
    }

    if (
      email &&
      decodedRegistrationToken.email !== email.toLowerCase().trim()
    ) {
      throw new AppError(httpStatus.BAD_REQUEST, "Email does not match");
    }

    if (
      decodedRegistrationToken.otpHash !==
      hashRegistrationOtp(otp, decodedRegistrationToken.email)
    ) {
      throw new AppError(httpStatus.BAD_REQUEST, "Invalid OTP");
    }

    const existingUser = await User.findOne({
      email: decodedRegistrationToken.email,
    });

    if (existingUser) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        "Email already exists, please try another email",
      );
    }

    await User.create({
      name: decodedRegistrationToken.name,
      email: decodedRegistrationToken.email,
      password: decodedRegistrationToken.password,
      phone: decodedRegistrationToken.phone,
      address: decodedRegistrationToken.address,
      country: decodedRegistrationToken.country,
      role: decodedRegistrationToken.role,
      verificationInfo: {
        token: "",
        verified: true,
      },
    });

    return sendResponse(res, {
      statusCode: httpStatus.OK,
      success: true,
      message: "Account created successfully",
      data: null,
    });
  }

  const user = await User.isUserExistsByEmail(email);
  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }

  const storedVerificationToken =
    user.verificationInfo?.token || user.password_reset_token;

  if (!storedVerificationToken) {
    throw new AppError(httpStatus.BAD_REQUEST, "Verification token missing");
  }

  let decoded;
  try {
    decoded = verifyToken(storedVerificationToken, process.env.OTP_SECRET);
  } catch (err) {
    throw new AppError(httpStatus.BAD_REQUEST, "OTP expired or invalid");
  }

  if (decoded.otp !== otp) {
    throw new AppError(httpStatus.BAD_REQUEST, "Invalid OTP");
  }

  if (user.verificationInfo?.token) {
    user.verificationInfo.verified = true;
  }

  user.verificationInfo.token = "";
  await user.save();

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Email verified successfully",
    data: null,
  });
});

export const changePassword = catchAsync(async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  if (!oldPassword || !newPassword) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Old password and new password are required",
    );
  }
  if (oldPassword === newPassword) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      "Old password and new password cannot be same",
    );
  }
  const user = await User.findById({ _id: req.user?._id });

  if (!user) {
    throw new AppError(httpStatus.NOT_FOUND, "User not found");
  }
  user.password = newPassword;
  await user.save();
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Password changed",
    data: "",
  });
});

export const refreshToken = catchAsync(async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    throw new AppError(400, "Refresh token is required");
  }
  const decoded = verifyToken(refreshToken, process.env.JWT_REFRESH_SECRET);
  const user = await User.findById(decoded._id);
  if (!user || user.refreshToken !== refreshToken) {
    throw new AppError(401, "Invalid refresh token");
  }

  const jwtPayload = {
    _id: user._id,
    email: user.email,
    role: user.role,
  };
  const accessToken = createToken(
    jwtPayload,
    process.env.JWT_ACCESS_SECRET,
    process.env.JWT_ACCESS_EXPIRES_IN,
  );
  const refreshToken1 = createToken(
    jwtPayload,
    process.env.JWT_REFRESH_SECRET,
    process.env.JWT_REFRESH_EXPIRES_IN,
  );
  user.refreshToken = refreshToken1;
  await user.save();
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: "Token refreshed successfully",
    data: { accessToken: accessToken, refreshToken: refreshToken1 },
  });
});

export const logout = catchAsync(async (req, res) => {
  const user = req.user?._id;
  const user1 = await User.findByIdAndUpdate(
    user,
    { refreshToken: "" },
    { new: true },
  );
  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Logged out successfully",
    data: "",
  });
});

export const authorizeRole = (...roles) => {
  return catchAsync(async (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      throw new AppError(httpStatus.FORBIDDEN, "Access denied for this role");
    }
    next();
  });
};
